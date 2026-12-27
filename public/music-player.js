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
 * after the first gesture), never blocks gameplay (playback errors are
 * swallowed by the rotation, never by the game), a track never repeats
 * back to back inside a playlist, and once sound is on the rotation
 * runs continuously on its own: a finished track hands off to the next,
 * a track that fails to load is skipped, and a playlist switch keeps
 * the music rolling, all without another tap. The one exception is the
 * player's own word: a stored sound choice of off (see sound-prompt.js)
 * keeps the rotation parked until the player uses this bar.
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
  var STORE_CHOICE_KEY = 'tap_sound_choice'; // shared with sound-prompt.js
  var MAX_SKIP_FAILURES = 8;       // failed tracks in a row before the rotation parks itself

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
  var choiceOff = readChoice() === 'off'; // the sound popup's No, honored until the bar says otherwise
  var consecutiveFailures = 0;   // failed track loads since the last clean play
  var loadSeq = 0;               // generation of the newest load; only signals from it may fail the rotation forward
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
  // Purpose: read the shared sound choice (see sound-prompt.js). Only
  // an explicit off parks the rotation; no answer yet means the first
  // gesture may start the music, as it always has.
  function readChoice() {
    try { return window.localStorage.getItem(STORE_CHOICE_KEY); } catch (e) { return null; }
  }
  // Purpose: the one gate every automatic start passes through, so a
  // stored No is honored by arming, by playlist switches, and by track
  // handoffs alike. Deliberate bar taps do not pass through here; they
  // are the player changing their mind, and they clear choiceOff.
  function mayAutoStart() {
    return armed && wantPlaying && !muted && !choiceOff;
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
    // A hidden tab throttles timers to a crawl, which would stretch a
    // 1.2 second fade across half a minute of double audio. Nobody is
    // listening to the fade in a hidden tab, so snap instead.
    if (typeof document !== 'undefined' && document.hidden) {
      if (fadeTimer) { clearInterval(fadeTimer); fadeTimer = null; }
      try { from.pause(); from.currentTime = 0; } catch (e) { /* already stopped */ }
      liveDeck = nextDeckIdx;
      applyVolume();
      return;
    }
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
  // Returns nothing; a load or play failure hands off to trackFailed,
  // which skips to the next track instead of letting one bad file stop
  // the music for the whole session.
  function playIndex(idx) {
    var list = PLAYLISTS[mode];
    if (!list.length) return;
    currentIndex = ((idx % list.length) + list.length) % list.length;
    var track = list[currentIndex];
    var nextDeckIdx = 1 - liveDeck;
    var deck = decks[nextDeckIdx];
    // Every load carries a generation number. The decks are reused, so
    // a late signal from a load this deck has already replaced (above
    // all the AbortError a play promise gives back when its track is
    // superseded) must not be counted against the track now loading.
    var seq = ++loadSeq;
    deck.src = MUSIC_DIR + track.file;
    deck.loop = false;
    // Muted is not stopped: the handoff fires either way, so the
    // rotation keeps rolling silently under a mute and an unmute lands
    // mid song instead of on a deck that ended an hour ago.
    deck.onended = function () { if (seq === loadSeq && wantPlaying && !choiceOff) advance(false); };
    deck.onerror = function () { if (seq === loadSeq) trackFailed(deck); };
    var p = deck.play();
    if (p && typeof p.catch === 'function') {
      p.then(
        function () { if (seq === loadSeq) consecutiveFailures = 0; },
        function () { if (seq === loadSeq) trackFailed(deck); });
    } else if (seq === loadSeq) {
      consecutiveFailures = 0;
    }
    crossfadeTo(nextDeckIdx);
    refreshBar();
  }

  // Purpose: one track failed to load or play. Skip to the next track
  // so the music never dies quietly on a single bad file. Callers guard
  // with the load generation, so only the current load can fail the
  // rotation forward, and after a full playlist's worth of failures in
  // a row the rotation parks itself rather than looping hot against a
  // music folder that is simply not there.
  function trackFailed(failedDeck) {
    consecutiveFailures += 1;
    if (!wantPlaying || choiceOff || consecutiveFailures > MAX_SKIP_FAILURES) {
      wantPlaying = false;
      refreshBar();
      return;
    }
    // Skip in list order, not at random: every remaining track gets
    // its try before any repeat, so one live track anywhere in the
    // list brings the music back within a single pass.
    playIndex(currentIndex + 1);
  }

  // Purpose: move to the next track in the active playlist. A manual
  // skip (from the bar) also counts as intent to hear music, so it
  // clears a previous pause.
  function advance(manual) {
    if (manual) {
      wantPlaying = true;
      choiceOff = false; // a bar tap is the player changing their mind
      if (muted) { muted = false; store(STORE_MUTE_KEY, '0'); }
    }
    playIndex(pickNext(PLAYLISTS[mode], currentIndex));
    refreshBar();
  }

  // Purpose: start the rotation the first time the player interacts
  // with the page. Browsers require that gesture before audio can
  // sound; arming earlier would just produce rejected play promises.
  function arm() {
    if (armed) return;
    armed = true;
    // The sound prompt writes its answer on the way into this very tap
    // (its button handlers run before this window listener), so read
    // the choice fresh: a tap on No must never start the music, not
    // even for the length of a click.
    choiceOff = readChoice() === 'off';
    if (mayAutoStart() && currentIndex < 0) playIndex(pickNext(PLAYLISTS[mode], -1));
    applyVolume();
    refreshBar();
  }

  function onToggle() {
    choiceOff = false; // the bar is the player speaking for themselves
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
    if (!muted && wantPlaying && !choiceOff) {
      // Unmuting is a promise the music is there. If the rotation never
      // started (the first gesture landed while muted) start it now; if
      // the live deck ended in the meantime, hand off to the next track.
      if (currentIndex < 0) { armed = true; playIndex(pickNext(PLAYLISTS[mode], -1)); }
      else if (decks[liveDeck].ended) advance(false);
    }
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
    if (mayAutoStart()) playIndex(pickNext(PLAYLISTS[mode], -1));
    else currentIndex = -1;
    refreshBar();
  }

  // Purpose: the sound popup's answer, applied. A Yes arrives inside
  // the player's own tap, so the music starts from that tap: any stored
  // mute is lifted, the rotation starts or resumes at the saved volume,
  // and from here the playlists run on their own. A No parks the
  // rotation (including a deck that the same tap's gesture may have
  // just started) until the player uses the bar. The choice itself is
  // stored by sound-prompt.js; this only drives the decks.
  function applyChoice(on) {
    if (on) {
      choiceOff = false;
      if (muted) { muted = false; store(STORE_MUTE_KEY, '0'); }
      wantPlaying = true;
      armed = true;
      if (currentIndex < 0) playIndex(pickNext(PLAYLISTS[mode], -1));
      else {
        // Resume the deck that actually holds the current track. The
        // live deck pointer lags a crossfade behind, and playing the
        // wrong deck could restart an old track or an empty element.
        var track = currentTrack();
        var mine = null;
        decks.forEach(function (d) {
          if (track && d.src && d.src.indexOf('/' + track.file) !== -1) mine = d;
        });
        if (mine && mine.ended) advance(false);
        else if (mine && mine.paused) {
          var seqAtCall = loadSeq;
          var p = mine.play();
          if (p && typeof p.catch === 'function') {
            p.catch(function () { if (seqAtCall === loadSeq) trackFailed(mine); });
          }
        } else if (!mine) playIndex(currentIndex);
        applyVolume();
      }
    } else {
      choiceOff = true;
      wantPlaying = false;
      decks.forEach(function (d) { try { d.pause(); } catch (e) { /* nothing playing */ } });
    }
    refreshBar();
  }

  // Purpose: a plain snapshot of the rotation for tests and the bar's
  // own debugging: which playlist, which track, and whether a deck is
  // audibly rolling right now.
  function getState() {
    var track = currentTrack();
    return {
      mode: mode,
      title: track ? track.title : null,
      file: track ? track.file : null,
      playing: decks.some(function (d) { return !d.paused && !d.ended; }),
      wantPlaying: wantPlaying,
      muted: muted,
      choiceOff: choiceOff,
      currentTime: decks[liveDeck].currentTime || 0,
      duration: decks[liveDeck].duration || 0
    };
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

  window.MusicPlayer = { setMode: setMode, applyChoice: applyChoice, getState: getState, playlists: PLAYLISTS };
})();
