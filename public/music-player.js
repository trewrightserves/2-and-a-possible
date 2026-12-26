/*
 * music-player.js: Autos Poiema streaming music for 2 and a Possible.
 *
 * What this is: a small self-contained player that streams Tre Wright's
 * own Autos Poiema and Flow-Up catalog inside the game. The lobby and
 * home screens play instrumentals and backing tracks; once a hand is
 * running, the rotation switches to the full songs. Every track is the
 * artist's own released music, served by this game's own server from
 * public/music, so the music plays every time anyone opens the game.
 *
 * How it runs: the module builds its own control bar (bottom left, clear
 * of the chat pill at bottom right), arms playback on the first tap or
 * key press anywhere on the page (browsers refuse audible autoplay
 * before a user gesture), and crossfades between two audio elements so
 * track changes and playlist switches never cut off hard. The bar also
 * carries a plain "Listen to more" link to the artist's links page
 * (autospoiema.com, which collects the Spotify, Apple Music, Deezer,
 * and YouTube links for Autos Poiema and Flow-Up); it opens in a new
 * tab so the game and the music keep running. The game page
 * calls MusicPlayer.setMode('lobby' or 'game') from its render loop;
 * the player handles the rest. Mute and volume choices persist in
 * localStorage so a player's setting survives reloads.
 *
 * Invariants: music never blocks page load (audio loads lazily, only
 * after the first gesture), never blocks gameplay (all playback errors
 * are swallowed and the bar simply shows the track as paused), and a
 * track never repeats back to back inside a playlist.
 *
 * No test file of its own; it is exercised end to end by the smoke
 * checks in the music build report (server range streaming plus a
 * headless page load that asserts the bar, the playlists, and the
 * mode switch).
 */
(function () {
  'use strict';

  // ---------- constants ----------
  // Why named: these are the tuning knobs a future editor will reach
  // for; none of them should hide inside the logic below.
  var FADE_MS = 1200;              // crossfade length between tracks
  var FADE_STEP_MS = 60;           // volume ramp step during a fade
  var DEFAULT_VOLUME = 0.55;       // gentle under-the-game level
  var MUSIC_DIR = '/music/';       // server route for the audio files
  var MORE_URL = 'https://autospoiema.com'; // artist links page: where players hear more
  var STORE_MUTE_KEY = 'tap_music_muted';
  var STORE_VOLUME_KEY = 'tap_music_volume';

  // ---------- playlists ----------
  // kind is stated honestly per track: 'instrumental' means the beat
  // with no lead vocal, 'backing' means a performance track (lead vocal
  // removed, arrangement intact), 'full' means the released song.
  var PLAYLISTS = {
    lobby: [
      { file: 'titan-fall-instrumental.mp3',    title: 'Titan Fall',    artist: 'Autos Poiema', kind: 'Instrumental' },
      { file: 'infinite-well-instrumental.mp3', title: 'Infinite Well', artist: 'Autos Poiema', kind: 'Instrumental' },
      { file: 'shine-instrumental.mp3',         title: 'Shine',         artist: 'Autos Poiema', kind: 'Instrumental' },
      { file: 'az-it-iz-instrumental.mp3',      title: 'Az It Iz',      artist: 'Autos Poiema', kind: 'Instrumental' },
      { file: 'let-us-pray-instrumental.mp3',   title: 'Let Us Pray',   artist: 'Flow-Up',      kind: 'Instrumental' },
      { file: 'trunk-knockin-backing.mp3',      title: 'Trunk Knockin', artist: 'Autos Poiema', kind: 'Performance track' }
    ],
    game: [
      { file: 'titan-fall.mp3',       title: 'Titan Fall',       artist: 'Autos Poiema', kind: 'Full song' },
      { file: 'infinite-well.mp3',    title: 'Infinite Well',    artist: 'Autos Poiema', kind: 'Full song' },
      { file: 'psalm-51.mp3',         title: 'Psalm 51',         artist: 'Autos Poiema', kind: 'Full song' },
      { file: 'shine.mp3',            title: 'Shine',            artist: 'Autos Poiema', kind: 'Full song' },
      { file: 'pure-money.mp3',       title: 'Pure Money',       artist: 'Flow-Up',      kind: 'Full song' },
      { file: 'maximus.mp3',          title: 'Maximus',          artist: 'Autos Poiema', kind: 'Full song' },
      { file: 'trunk-knockin.mp3',    title: 'Trunk Knockin',    artist: 'Autos Poiema', kind: 'Full song' },
      { file: 'first-conference.mp3', title: 'First Conference', artist: 'Autos Poiema', kind: 'Full song' }
    ]
  };

  // ---------- state ----------
  var mode = 'lobby';            // which playlist is active
  var currentIndex = -1;         // index into the active playlist
  var armed = false;             // true after the first user gesture
  var wantPlaying = true;        // the player's intent; pause flips it
  var muted = readBool(STORE_MUTE_KEY, false);
  var volume = readVolume();
  var decks = [new Audio(), new Audio()]; // two decks for crossfades
  var liveDeck = 0;              // which deck is audible right now
  var fadeTimer = null;
  decks.forEach(function (d) { d.preload = 'none'; });

  // ---------- small storage helpers ----------
  // Purpose: read persisted settings without ever throwing, because
  // localStorage can be unavailable (private mode, blocked cookies).
  function readBool(key, fallback) {
    try { var v = window.localStorage.getItem(key); return v === null ? fallback : v === '1'; }
    catch (e) { return fallback; }
  }
  function readVolume() {
    try {
      var v = parseFloat(window.localStorage.getItem(STORE_VOLUME_KEY));
      return (isFinite(v) && v >= 0 && v <= 1) ? v : DEFAULT_VOLUME;
    } catch (e) { return DEFAULT_VOLUME; }
  }
  function store(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* setting just will not persist */ }
  }

  // ---------- control bar ----------
  // Purpose: build the player's own DOM and styles so the game page
  // only has to include this one script. The bar sits bottom left;
  // the game's chat pill owns bottom right.
  var els = {};
  function buildBar() {
    var style = document.createElement('style');
    style.textContent =
      '#music-bar{position:fixed;left:10px;bottom:10px;z-index:24;display:flex;align-items:center;gap:6px;' +
      'background:rgba(8,43,32,.92);border:1px solid rgba(245,185,33,.55);border-radius:999px;padding:6px 10px;' +
      'max-width:min(94vw,540px);box-shadow:0 4px 14px rgba(0,0,0,.45);font-size:12px;color:#f7f3e8}' +
      '#music-bar button{width:auto;display:inline-block;margin:0;padding:6px 9px;font-size:13px;border-radius:999px}' +
      '#music-bar a{color:#ffd968;text-decoration:underline;white-space:nowrap;padding:6px 2px}' +
      '#music-bar .mb-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#ffd968}' +
      '#music-bar .mb-kind{color:#9fc5b2}' +
      '#music-bar input[type=range]{width:64px;accent-color:#f5b921}' +
      '@media (max-width:520px){#music-bar input[type=range]{display:none}}';
    document.head.appendChild(style);

    var bar = document.createElement('div');
    bar.id = 'music-bar';
    bar.innerHTML =
      '<button id="mb-toggle" type="button" title="Play or pause the music">II</button>' +
      '<button id="mb-next" type="button" title="Next track">&gt;&gt;</button>' +
      '<span class="mb-label" id="mb-label">Autos Poiema radio</span>' +
      '<span class="mb-kind" id="mb-kind"></span>' +
      '<a id="mb-more" href="' + MORE_URL + '" target="_blank" rel="noopener" title="Hear more Autos Poiema and Flow-Up">Listen to more</a>' +
      '<button id="mb-mute" type="button" title="Mute or unmute"></button>' +
      '<input id="mb-volume" type="range" min="0" max="100" step="1" title="Music volume">';
    document.body.appendChild(bar);
    els.toggle = bar.querySelector('#mb-toggle');
    els.next = bar.querySelector('#mb-next');
    els.label = bar.querySelector('#mb-label');
    els.kind = bar.querySelector('#mb-kind');
    els.mute = bar.querySelector('#mb-mute');
    els.volume = bar.querySelector('#mb-volume');
    els.volume.value = String(Math.round(volume * 100));
    els.toggle.addEventListener('click', onToggle);
    els.next.addEventListener('click', function () { advance(true); });
    els.mute.addEventListener('click', onMute);
    els.volume.addEventListener('input', function () {
      volume = els.volume.value / 100;
      store(STORE_VOLUME_KEY, String(volume));
      applyVolume();
    });
    refreshBar();
  }

  // Purpose: repaint the bar from current state (track, play intent,
  // mute). Called after every state change so the bar never lies.
  function refreshBar() {
    var track = currentTrack();
    if (track) {
      els.label.textContent = track.title + ' - ' + track.artist;
      els.kind.textContent = track.kind;
    }
    els.toggle.textContent = wantPlaying && !muted ? 'II' : '>';
    els.mute.textContent = muted ? 'Muted' : 'Sound';
  }

  // ---------- playback engine ----------
  function currentTrack() {
    var list = PLAYLISTS[mode];
    return currentIndex >= 0 && currentIndex < list.length ? list[currentIndex] : null;
  }

  // Purpose: pick the next index in a list, never the track that is
  // already playing, so a one-track feel never develops by chance.
  function pickNext(list, avoid) {
    if (list.length <= 1) return 0;
    var idx = avoid;
    while (idx === avoid) idx = Math.floor(Math.random() * list.length);
    return idx;
  }

  // Purpose: apply mute and volume to both decks. The idle deck is
  // always silent; the live deck gets the player's chosen level.
  function applyVolume() {
    decks.forEach(function (d, i) {
      d.muted = muted;
      if (i !== liveDeck) d.volume = 0;
    });
    decks[liveDeck].volume = muted ? 0 : volume;
  }

  // Purpose: ramp the live deck down and the idle deck up, then swap
  // which deck is live. Side effect: the old track is paused and
  // rewound once the fade completes so it cannot leak audio later.
  function crossfadeTo(nextDeckIdx) {
    var from = decks[liveDeck];
    var to = decks[nextDeckIdx];
    var target = muted ? 0 : volume;
    var steps = Math.max(1, Math.round(FADE_MS / FADE_STEP_MS));
    var step = 0;
    if (fadeTimer) clearInterval(fadeTimer);
    to.volume = 0;
    fadeTimer = setInterval(function () {
      step += 1;
      var t = step / steps;
      from.volume = Math.max(0, (muted ? 0 : volume) * (1 - t));
      to.volume = target * t;
      if (step >= steps) {
        clearInterval(fadeTimer); fadeTimer = null;
        try { from.pause(); from.currentTime = 0; } catch (e) { /* already stopped */ }
        liveDeck = nextDeckIdx;
        applyVolume();
      }
    }, FADE_STEP_MS);
  }

  // Purpose: load a track onto the idle deck and crossfade to it.
  // Returns nothing; on any load or play failure the bar shows the
  // track as paused and the game carries on without music.
  function playIndex(idx) {
    var list = PLAYLISTS[mode];
    if (!list.length) return;
    currentIndex = ((idx % list.length) + list.length) % list.length;
    var track = list[currentIndex];
    var nextDeckIdx = 1 - liveDeck;
    var deck = decks[nextDeckIdx];
    deck.src = MUSIC_DIR + track.file;
    deck.loop = false;
    deck.onended = function () { if (wantPlaying && !muted) advance(false); };
    deck.onerror = function () { wantPlaying = false; refreshBar(); };
    var p = deck.play();
    if (p && typeof p.catch === 'function') {
      p.catch(function () { wantPlaying = false; refreshBar(); });
    }
    crossfadeTo(nextDeckIdx);
    refreshBar();
  }

  // Purpose: move to the next track in the active playlist. A manual
  // skip (from the bar) also counts as intent to hear music, so it
  // clears a previous pause.
  function advance(manual) {
    if (manual) { wantPlaying = true; if (muted) { muted = false; store(STORE_MUTE_KEY, '0'); } }
    playIndex(pickNext(PLAYLISTS[mode], currentIndex));
    refreshBar();
  }

  // Purpose: start the rotation the first time the player interacts
  // with the page. Browsers require that gesture before audio can
  // sound; arming earlier would just produce rejected play promises.
  function arm() {
    if (armed) return;
    armed = true;
    if (wantPlaying && !muted && currentIndex < 0) playIndex(pickNext(PLAYLISTS[mode], -1));
    applyVolume();
    refreshBar();
  }

  function onToggle() {
    arm();
    if (muted) { muted = false; store(STORE_MUTE_KEY, '0'); wantPlaying = true; }
    else wantPlaying = !wantPlaying;
    var deck = decks[liveDeck];
    if (wantPlaying) {
      if (currentIndex < 0) { playIndex(pickNext(PLAYLISTS[mode], -1)); }
      else { var p = deck.play(); if (p && p.catch) p.catch(function () {}); applyVolume(); }
    } else {
      try { deck.pause(); } catch (e) { /* nothing playing */ }
    }
    refreshBar();
  }

  function onMute() {
    muted = !muted;
    store(STORE_MUTE_KEY, muted ? '1' : '0');
    if (!muted && wantPlaying && currentIndex < 0) arm();
    applyVolume();
    refreshBar();
  }

  // ---------- public face ----------
  // Purpose: the one call the game page makes. Switching mode keeps
  // the music rolling but moves to the matching playlist: instrumentals
  // while folks gather, full songs once the cards are out.
  function setMode(nextMode) {
    if (!PLAYLISTS[nextMode] || nextMode === mode) return;
    mode = nextMode;
    if (armed && wantPlaying && !muted) playIndex(pickNext(PLAYLISTS[mode], -1));
    else currentIndex = -1;
    refreshBar();
  }

  // ---------- boot ----------
  // The script is loaded at the end of the page body, so the DOM is
  // ready. Gesture listeners are one-time: after arming they remove
  // themselves so they cost nothing for the rest of the session.
  function boot() {
    buildBar();
    var gesture = function () {
      arm();
      window.removeEventListener('pointerdown', gesture);
      window.removeEventListener('keydown', gesture);
    };
    window.addEventListener('pointerdown', gesture);
    window.addEventListener('keydown', gesture);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.MusicPlayer = { setMode: setMode, playlists: PLAYLISTS };
})();
