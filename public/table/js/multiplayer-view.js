/*
 * multiplayer-view.js: over the shoulder view of a real multiplayer room.
 *
 * Parts: seat rotation, sound from state diffs, 3D scene sync, score and
 * plates, hand, lobby sheet and action panels, chat door, renege call
 * outs, score and last book.
 * How to test: test/multiplayer-table-test.js, then four phone clients.
 *
 * Module purpose: one game, two views. Classic owns the WebSocket and the
 * server owns every rule; this module only draws the per player state it is
 * handed and sends the same action messages Classic sends.
 * Flow: classic render calls render(state); relative seats put self in the
 * foreground, plus one left, partner across, plus three right.
 * Invariants: no solo API, no second engine, no hidden hand ever requested,
 * real names on every plate, cast bodies are seat avatars only and a human
 * chosen look, and every plate carries that look beside the real name.
 * Test location: test/multiplayer-table-test.js and screenshot harness.
 */

import { collectDelayMs, createTableView } from './scene.js';
import { cardImageUrl } from './cards.js';
import { isMuted, playSound, setMuted, wakeSound } from './sound.js';

const SEAT_COUNT = 4;
const ASSET_BASE = '/table/assets/';
const REACTIONS = ['😂', '😎', '👏', '🔥', '😮', '🎉', '😅', '🤝'];
const BLIND_VALUES = [6, 7, 8, 9, 10];
// The four looks the server allows, in server order. Portraits are the
// animated medallion art; scene.js owns which realistic bodies exist.
const AVATARS = Object.freeze([
  { id: 'host', label: 'Host', portrait: '/characters/char-host-final.webp' },
  { id: 'junebug', label: 'June Bug', portrait: '/characters/char-junebug-final.webp' },
  { id: 'bertha', label: 'Bertha', portrait: '/characters/char-bertha-final.webp' },
  { id: 'peaches', label: 'Peaches', portrait: '/characters/char-peaches-final.webp' },
]);
const AVATAR_BY_ID = Object.freeze(Object.fromEntries(AVATARS.map((a) => [a.id, a])));
// Classic owns this saved look. The table picker writes it only after
// the server state proves the pick landed, never on the tap alone.
const AVATAR_STORAGE_KEY = 'tap-avatar';
// The player's own mute choice, kept across rooms and reloads. Solo has
// its own page and its own switch, so this key never moves solo sound.
const SOUND_STORAGE_KEY = 'tap-table-sound-muted';
const CARD_STAGGER_MS = 80; // missed plays landing together still sound played
const TURN_CUE_DELAY_MS = 200; // the card or bid lands first, then your move
const REACTION_MS = 1400;
const BOSTON_MS = 5000;

/* Purpose: map a real seat to this viewer. 0 self, 1 left, 2 partner, 3 right. */
export function relativeSeat(viewerSeat, seat) {
  return ((seat - viewerSeat) % SEAT_COUNT + SEAT_COUNT) % SEAT_COUNT;
}

/* Purpose: rotate players and plays without changing any server fact. */
export function rotateState(state) {
  const viewer = state.you.seat;
  const byRelative = [];
  for (const player of state.players || []) {
    byRelative[relativeSeat(viewer, player.seat)] = player;
  }
  const rotatePlays = (plays) => (plays || []).map((play) => ({
    ...play, realSeat: play.seat, seat: relativeSeat(viewer, play.seat),
  }));
  return { byRelative, trick: rotatePlays(state.trick),
    lastTrick: state.lastTrick ? { ...state.lastTrick,
      plays: rotatePlays(state.lastTrick.plays),
      realWinnerSeat: state.lastTrick.winnerSeat,
      winnerSeat: relativeSeat(viewer, state.lastTrick.winnerSeat) } : null };
}

/* Purpose: escape player supplied text before it enters HUD markup. */
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>\"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' }[c]));
}

/* Purpose: trump for sound only. The server still judges every winner
 * and cut; this only decides whether a landing card snaps or stings,
 * the same fallback solo uses, JJDD deuces included. */
function soundIsTrump(card, settings) {
  if (!card) return false;
  if (card.trump !== undefined) return Boolean(card.trump);
  return Boolean(card.joker) || card.suit === 'S'
    || Boolean(settings && settings.jjdd && card.rank === 2
      && (card.suit === 'S' || card.suit === 'D'));
}

/* Purpose: plan sound cues from one server state to the next. Pure: it
 * returns [{ key, cue, delayMs }] and plays nothing, so a harness can
 * prove the diffs without ears. Keys carry room, hand, trick, and the
 * play or bid itself, and the caller keeps a seen set, so a re-render
 * or a reconnect replaying the same state can never double fire. The
 * first state of a room is silent: joining mid hand is not a fanfare. */
export function soundEventsFor(prev, next) {
  if (!prev || !next || prev.code !== next.code) return [];
  const events = [];
  const booksOf = (state) => (state.tricksWon || []).reduce((a, b) => a + b, 0);
  const base = `${next.code}:h${next.handNumber}`;
  // Plays on the felt, with their trick number. A finished trick in the
  // server pause is the last trick; a live trick is books plus one, so
  // the fourth card keeps one key across the pause boundary.
  const shown = (state) => {
    if (state.phase !== 'playing') return { plays: [], trick: 0 };
    if (!(state.trick || []).length && state.currentTurn == null && state.lastTrick) {
      return { plays: state.lastTrick.plays || [], trick: booksOf(state) };
    }
    return { plays: state.trick || [], trick: booksOf(state) + 1 };
  };
  const before = shown(prev);
  const after = shown(next);
  const seenPlays = prev.handNumber === next.handNumber && before.trick === after.trick
    ? new Set(before.plays.map((play) => `${play.seat}:${play.card.id}`)) : new Set();
  const fresh = after.plays.filter((play) => !seenPlays.has(`${play.seat}:${play.card.id}`));
  const led = after.plays[0];
  fresh.forEach((play, index) => {
    const cut = led && play.seat !== led.seat && !soundIsTrump(led.card, next.settings)
      && soundIsTrump(play.card, next.settings);
    events.push({ key: `${base}:t${after.trick}:play:${play.seat}:${play.card.id}`,
      cue: cut ? 'cut' : 'card', delayMs: index * CARD_STAGGER_MS });
  });
  // Book taken: the collect lands when the rake starts on screen, timed
  // by the scene itself. Only in the playing pause, so a client that
  // missed the pause does not rake a hand that already scored.
  const lastKey = (state) => state.lastTrick
    ? `${state.handNumber}:${booksOf(state)}:${state.lastTrick.winnerSeat}:`
      + (state.lastTrick.plays || []).map((play) => play.card.id).join(',')
    : '';
  if (next.phase === 'playing' && next.currentTurn == null && next.lastTrick
    && lastKey(prev) !== lastKey(next)) {
    events.push({ key: `${base}:t${booksOf(next)}:book:${next.lastTrick.winnerSeat}`,
      cue: 'collect', delayMs: collectDelayMs('multiplayer') });
  }
  // Bids, from the public labels every player sees. A new hand starts
  // from no bids, whatever the last hand held.
  for (const player of next.players || []) {
    const was = prev.handNumber === next.handNumber
      ? (prev.players || []).find((p) => p.seat === player.seat) : null;
    if (player.bid && (!was || was.bid !== player.bid)) {
      events.push({ key: `${base}:bid:${player.seat}:${player.bid}`, cue: 'bid', delayMs: 0 });
    }
  }
  // Your move: play, bid, kitty, or the blind window, keyed to the exact
  // turn so the same turn re-rendered stays quiet and the next one speaks.
  const turnOf = (state) => {
    const me = state.you || {};
    if (state.phase === 'playing' && state.currentTurn === me.seat) {
      return `t${booksOf(state) + 1}:n${(state.trick || []).length}:play`;
    }
    if (state.phase === 'bidding' && state.bidTurn === me.seat) return 'bid';
    if (state.phase === 'kitty' && state.kittyWinnerIdx === me.seat) return 'kitty';
    if (state.phase === 'blind' && me.blindDecision === 'pending') return 'blind';
    return null;
  };
  const myTurn = turnOf(next);
  if (myTurn && (prev.handNumber !== next.handNumber || turnOf(prev) !== myTurn)) {
    events.push({ key: `${base}:turn:${myTurn}`, cue: 'turn', delayMs: TURN_CUE_DELAY_MS });
  }
  // Hand result, once per hand: Boston or ten on the first, or our set.
  if (['handEnd', 'gameOver'].includes(next.phase) && next.lastHand
    && !(['handEnd', 'gameOver'].includes(prev.phase) && prev.lastHand
      && prev.lastHand.handNumber === next.lastHand.handNumber)) {
    const hand = next.lastHand;
    if (hand.bostonTeam != null || hand.tenOnFirstTeam != null) {
      events.push({ key: `${base}:boston`, cue: 'boston', delayMs: 0 });
    } else if ((hand.results || [])[next.you.team]
      && hand.results[next.you.team].set) {
      events.push({ key: `${base}:set`, cue: 'set', delayMs: 0 });
    }
  }
  return events;
}

/* Purpose: create the multiplayer table inside root.
 * api.send sends on the active classic socket; api.onClassic and api.onChat
 * return control to classic surfaces in the same room. */
export function createMultiplayerTable(root, api) {
  root.innerHTML = `
    <canvas id="mp-scene" aria-label="3D Spades table"></canvas>
    <div id="mp-score"></div>
    <div id="mp-controls"></div>
    <div id="mp-status"></div>
    <div id="mp-plates"></div>
    <div id="mp-banner"></div>
    <div id="mp-fan"></div>
    <button id="mp-play" class="mp-primary" hidden>Play card</button>
    <div id="mp-panel" hidden></div>`;
  const el = (id) => root.querySelector(`#${id}`);
  const scene = createTableView(el('mp-scene'), ASSET_BASE);
  let state = null;
  let selected = null;
  let kittyPicks = new Set();
  let panelMode = null; // null, last, callout, reactions
  let calloutPick = { seat: null, n: null };
  let roomCode = null;
  let reactionKey = '';
  let bostonKey = '';
  let pendingAvatar = null;
  let heardCues = new Set(); // sound event keys already played this room
  let soundTimers = [];
  // Mute is the player's, restored before the first render. No audio
  // context exists yet; the first real tap in the table wakes it, so
  // nothing ever autoplays and a muted player stays muted.
  try { setMuted(window.localStorage.getItem(SOUND_STORAGE_KEY) === '1'); }
  catch { /* private mode keeps the default */ }
  root.addEventListener('pointerdown', () => wakeSound());
  root.addEventListener('keydown', () => wakeSound());
  /* Purpose: one fullscreen request from a real tap, refusal swallowed.
   * The document element fills the screen, not the table root: the
   * shared music bar is a child of body, and fullscreening the table
   * alone would hide it. Where the API does not exist (iPhone Safari
   * has no element fullscreen) this is a no-op; the layout stands alone. */
  function askFullscreen() {
    const rootEl = document.documentElement;
    const ask = rootEl.requestFullscreen || rootEl.webkitRequestFullscreen;
    if (!ask || document.fullscreenElement || document.webkitFullscreenElement) return;
    try {
      const asked = ask.call(rootEl);
      if (asked && asked.catch) asked.catch(() => {});
    } catch { /* refused is an answer */ }
  }
  /* Purpose: landscape phone shape, where the hand earns one row. */
  const landscapePhone = () => window.matchMedia(
    '(max-height: 500px) and (min-width: 600px)').matches;
  let layoutKey = landscapePhone() ? 'landscape' : 'portrait';
  /* Purpose: resize the scene, and re-deal the hand tiers when the
   * phone truly turned. A same shape resize must not restart sound,
   * reactions, or a scroll position. */
  function resize() {
    scene.resize();
    const key = landscapePhone() ? 'landscape' : 'portrait';
    if (state && key !== layoutKey) { layoutKey = key; render(state); }
    else layoutKey = key;
  }
  window.addEventListener('resize', resize);

  /* Purpose: one player look, with a seat order fallback only for a
   * state from before avatars. A current server always sends the id. */
  function avatarOf(player) {
    return AVATAR_BY_ID[player && player.avatar] ? player.avatar
      : AVATARS[(player && player.seat) || 0].id;
  }
  /* Purpose: the round portrait beside a real name. The image is the
   * chosen look, the words beside it stay the person. */
  function avatarMedallion(player, extraClass = '') {
    const avatar = AVATAR_BY_ID[avatarOf(player)];
    return `<span class="mp-avatar ${extraClass}" data-avatar="${avatar.id}" aria-hidden="true"><img src="${avatar.portrait}" alt=""></span>`;
  }

  /* Purpose: team display names from real seated players. */
  function teamNames(team) {
    return state.players.filter((p) => p.team === team).map((p) => p.name).join(' + ')
      || `Team ${team + 1}`;
  }
  /* Purpose: the kitty mode, including the legacy boolean shape. */
  function kittyMode() {
    const k = state.settings.kitty;
    return ['off', 'highbidder', 'dealer'].includes(k) ? k : k === true ? 'highbidder' : 'off';
  }
  /* Purpose: send one classic room action. The server remains the judge. */
  function send(message) { api.send(message); }

  /* Purpose: score, room code, and one row of view controls. */
  function renderTop() {
    const mine = state.you.team;
    const other = 1 - mine;
    const box = (team, cls) => `<div class="mp-team ${cls}"><small>${esc(teamNames(team))}</small>
      <strong>${state.scores[team]}</strong><span>${state.settings.gameFormat === 'bestOf7'
        ? `${state.roundsWon[team]} rounds` : `${state.bags[team]} bags`}</span></div>`;
    el('mp-score').innerHTML = `${box(mine, '')}
      <div id="mp-handno">${esc(state.code)} · ${state.phase === 'lobby' ? 'LOBBY'
        : `HAND ${state.handNumber}`}</div>${box(other, 'opp')}`;
    const canCall = state.settings.renegeCallOuts
      && ['playing', 'handEnd'].includes(state.phase) && (state.handTricks || []).length;
    el('mp-controls').innerHTML = `
      <button data-act="classic">Classic</button>
      <button data-act="chat">Chat</button>
      <button data-act="reactions">React</button>
      <button data-act="sound" aria-pressed="${isMuted()}"
        aria-label="Table sound ${isMuted() ? 'off' : 'on'}">♪ ${isMuted() ? 'Off' : 'On'}</button>
      ${state.lastTrick ? '<button data-act="last">Last</button>' : ''}
      ${canCall ? '<button data-act="callout">Call out</button>' : ''}`;
    el('mp-controls').querySelectorAll('button').forEach((button) => {
      button.addEventListener('click', () => {
        const act = button.dataset.act;
        if (act === 'classic') return api.onClassic();
        if (act === 'chat') return api.onChat();
        if (act === 'sound') {
          wakeSound();
          const muted = setMuted(!isMuted());
          try { window.localStorage.setItem(SOUND_STORAGE_KEY, muted ? '1' : '0'); }
          catch { /* private mode: the choice still holds this session */ }
          if (!muted) playSound('turn'); // proof, in the cue they will hear most
          return render(state);
        }
        panelMode = panelMode === act ? null : act;
        render(state);
      });
    });
    const books = [0, 1].map((t) => state.players.filter((p) => p.team === t)
      .reduce((sum, p) => sum + p.tricks, 0));
    el('mp-status').textContent = state.phase === 'lobby'
      ? 'Same room, same people. Table view.'
      : `♠ ${state.spadesBroken ? 'broken' : 'not broken'} · Us ${books[mine]} books · Them ${books[other]} books`;
  }

  /* Purpose: real nameplates with the chosen look beside the person.
   * Self keeps a larger medallion because three looks have no back art
   * yet, and no fake body is drawn for them. */
  function renderPlates(rotated) {
    const active = state.phase === 'playing' ? state.currentTurn
      : state.phase === 'bidding' ? state.bidTurn
        : state.phase === 'kitty' ? state.kittyWinnerIdx : null;
    el('mp-plates').innerHTML = rotated.byRelative.map((p, rel) => {
      if (!p) return '';
      const tags = [rel === 2 ? 'PARTNER' : '', p.isHost ? 'HOST' : '',
        p.isBot ? 'BOT' : '', p.seat === state.dealerIdx && state.phase !== 'lobby' ? 'DEALER' : '',
        !p.connected ? 'OFFLINE' : ''].filter(Boolean).join(' · ');
      const meta = state.phase === 'lobby'
        ? `${p.isBot ? esc(p.personality || 'Bot') : 'Real player'}${p.career ? ` · ${p.career.gamesWon} W · ${p.career.booksWon} books` : ''}`
        : `Bid ${state.selfBidHand ? 'bids itself' : esc(p.bid || '...')} · ${p.tricks} books · ${p.cardCount} cards`;
      return `<div class="mp-plate ${p.team === state.you.team ? '' : 'opp'} ${active === p.seat ? 'active' : ''} ${p.connected ? '' : 'off'}"
        data-rel="${rel}" data-real-seat="${p.seat}" data-avatar="${avatarOf(p)}">
        <div class="nm">${avatarMedallion(p, rel === 0 ? 'self' : '')}
        <span>${esc(rel === 0 ? `You · ${p.name}` : p.name)}</span>
        ${tags ? `<span class="mp-tag">${tags}</span>` : ''}</div>
        <div class="meta">${meta}</div></div>`;
    }).join('');
  }

  /* Purpose: one plain line saying whose move it is. */
  function bannerText() {
    const me = state.you;
    const name = (seat) => (state.players[seat] || {}).name || 'The table';
    if (state.phase === 'lobby') return 'LOBBY';
    if (state.phase === 'blind') return me.blindDecision === 'pending' ? 'BLIND WINDOW' : 'BLIND CALLS';
    if (state.phase === 'bidding') return state.bidTurn === me.seat ? 'YOUR BID' : `${name(state.bidTurn)} TO BID`;
    if (state.phase === 'kitty') return state.kittyWinnerIdx === me.seat ? 'YOUR KITTY' : `${name(state.kittyWinnerIdx)} HAS THE KITTY`;
    if (state.phase === 'playing') return state.currentTurn === me.seat ? 'YOUR TURN'
      : state.currentTurn == null ? 'BOOK TAKEN' : `${name(state.currentTurn)} TO PLAY`;
    if (state.phase === 'handEnd') return 'HAND SCORED';
    return 'GAME OVER';
  }

  /* Purpose: draw only this viewer's hand, in two readable tiers when full. */
  function renderHand() {
    const me = state.you;
    const fan = el('mp-fan');
    const showKitty = state.phase === 'kitty' && state.kittyWinnerIdx === me.seat;
    if (!showKitty) kittyPicks = new Set();
    if (state.phase === 'blind' && me.blindDecision === 'pending') {
      fan.innerHTML = `<div class="mp-tier front">${Array.from({ length: 7 }, () =>
        `<span class="mp-card"><img src="${ASSET_BASE}card-back-v5.webp" alt="Face down card"></span>`).join('')}</div>`;
      el('mp-play').hidden = true;
      return;
    }
    const cards = me.hand || [];
    // Portrait stacks two tiers. A landscape phone is wide enough for
    // one row of thirteen at full readable size, so it gets one row;
    // only a kitty hand past thirteen stacks again.
    const oneRow = landscapePhone() ? 13 : 7;
    const split = cards.length > oneRow ? Math.ceil(cards.length / 2) : 0;
    fan.dataset.tiers = split ? '2' : '1';
    fan.dataset.count = cards.length;
    const tier = (list, cls) => list.length ? `<div class="mp-tier ${cls}">${list.map((card) => {
      const legal = state.phase === 'playing' && state.currentTurn === me.seat
        && (me.legal || []).includes(card.id);
      const dim = state.phase === 'playing' && state.currentTurn === me.seat && !legal;
      return `<button class="mp-card ${legal ? 'legal' : ''} ${dim ? 'dim' : ''} ${selected === card.id ? 'selected' : ''} ${kittyPicks.has(card.id) ? 'picked' : ''}"
        data-card="${esc(card.id)}" aria-label="${esc(card.label || card.id)}${legal ? ', legal play' : ''}">
        <img src="${cardImageUrl(card)}" alt=""></button>`;
    }).join('')}</div>` : '';
    fan.innerHTML = tier(cards.slice(0, split), 'back') + tier(cards.slice(split), 'front');
    fan.querySelectorAll('[data-card]').forEach((button) => button.addEventListener('click', () => {
      const id = button.dataset.card;
      if (showKitty) {
        const max = kittyMode() === 'dealer' ? 2 : 4;
        if (kittyPicks.has(id)) kittyPicks.delete(id);
        else if (kittyPicks.size < max) kittyPicks.add(id);
        return render(state);
      }
      if (state.phase !== 'playing' || state.currentTurn !== me.seat
        || !(me.legal || []).includes(id)) return;
      if (selected === id) { selected = null; return send({ type: 'playCard', cardId: id }); }
      selected = id;
      render(state);
    }));
    const play = el('mp-play');
    play.hidden = !selected;
    play.onclick = () => { const id = selected; selected = null; if (id) send({ type: 'playCard', cardId: id }); };
  }

  /* Purpose: the lobby look picker. Your look is marked, a look held
   * by somebody else is disabled with their name, and a free look sends
   * the one server message. The server still judges races. */
  function avatarPicker() {
    const mine = avatarOf({ avatar: state.you.avatar, seat: state.you.seat });
    return `<div class="mp-looks"><div class="mp-kicker">Your look</div>
      <div class="mp-look-grid">${AVATARS.map((avatar) => {
        const holder = state.players.find((p) => avatarOf(p) === avatar.id);
        const current = avatar.id === mine;
        const taken = holder && holder.seat !== state.you.seat;
        return `<button class="mp-look ${current ? 'current' : ''}" data-avatar-pick="${avatar.id}"
          aria-pressed="${current}" ${taken ? 'disabled' : ''}
          aria-label="${avatar.label}${current ? ', your look' : taken ? `, taken by ${esc(holder.name)}` : ''}">
          <span class="mp-avatar pick" data-avatar="${avatar.id}" aria-hidden="true"><img src="${avatar.portrait}" alt=""></span>
          <span>${avatar.label}</span>
          <small>${current ? 'You' : taken ? esc(holder.name) : 'Free'}</small></button>`;
      }).join('')}</div></div>`;
  }

  /* Purpose: lobby settings and seats, using classic host permissions. */
  function lobbyPanel() {
    const s = state.settings;
    const dis = state.isHost ? '' : 'disabled';
    const check = (key, label) => `<label><input type="checkbox" data-rule="${key}" ${s[key] ? 'checked' : ''} ${dis}> ${label}</label>`;
    // Which deuce rides higher under JJDD. A server from before the
    // setting sends nothing, and the original order is spade high.
    const deuceHigh = s.jjddDeuceHigh === 'diamond' ? 'diamond' : 'spade';
    const deuceLabel = deuceHigh === 'diamond' ? 'Diamond deuce high' : 'Spade deuce high';
    const deuceRow = !s.jjdd ? '' : state.isHost
      ? `<div class="mp-deuce"><label for="mp-jjdd-deuce">Deuce high</label>
        <select id="mp-jjdd-deuce">
          <option value="spade">Spade deuce high</option>
          <option value="diamond">Diamond deuce high</option>
        </select>
        <small>Big Joker, Little Joker, then the high deuce, then the other deuce.</small></div>`
      : `<p class="mp-deuce-note">JJDD: ${deuceLabel}</p>`;
    return `<div class="mp-kicker">Share this code</div><div class="mp-code">${esc(state.code)}</div>
      ${avatarPicker()}
      ${state.players.map((p) => `<div class="mp-lobby-row"><span class="mp-lobby-person">${avatarMedallion(p)}<span><b>${esc(p.name)}</b>
        ${p.isHost ? ' · Host' : ''}${p.isBot ? ` · Bot ${esc(p.personality || '')}` : ' · Real player'}
        ${p.career ? `<br><small>${p.career.gamesWon} W · ${p.career.booksWon} books</small>` : ''}</span></span>
        <span>Team ${p.team + 1}${state.isHost && p.isBot ? ` <button class="mp-chip" data-remove="${esc(p.id)}">Remove</button>` : ''}</span></div>`).join('')}
      <div class="mp-settings">
        ${check('jjdd', 'Joker Joker Deuce Deuce')}
        ${deuceRow}
        <select id="mp-kitty" ${dis}><option value="off">Kitty: Off</option><option value="highbidder">Kitty: High Bidder</option><option value="dealer">Kitty: Dealer</option></select>
        ${check('firstHandBidsItself', 'First Hand Bids Itself')}
        ${check('blindBids', 'Blind Bids')}
        ${check('renegeCallOuts', 'Renege Call Outs')}
        <select id="mp-format" ${dis}><option value="250">Points to 250</option><option value="350">Points to 350</option><option value="500">Points to 500</option><option value="750">Points to 750</option><option value="bestOf7">Best of 7</option></select>
      </div>
      <div class="mp-row mp-lobby-actions">${state.isHost && state.players.length < 4 ? '<button data-lobby="bot">Add bot</button>' : ''}
      ${state.isHost ? '<button class="mp-primary" data-lobby="start">Start game</button>' : '<p>Waiting on the host to start.</p>'}</div>`;
  }

  /* Purpose: hand and game result from server scoring, never recalculated. */
  function scorePanel() {
    const lh = state.lastHand;
    if (!lh) return `<h2>${state.phase === 'gameOver' ? 'Game over' : 'Hand scored'}</h2>`;
    const rows = lh.results.map((r) => `<tr><th>${esc(teamNames(r.team))}</th>
      <td>bid ${r.teamBid}</td><td>${r.teamTricks} books</td>
      <td><b>${r.total >= 0 ? '+' : ''}${r.total}</b>${r.set ? ' SET' : ''}</td></tr>`).join('');
    const boston = lh.bostonTeam != null ? `<p><b>BOSTON: ${esc(teamNames(lh.bostonTeam))} took every book.</b></p>` : '';
    const over = state.phase === 'gameOver'
      ? `<p><b>${esc(teamNames(state.winnerTeam))} take the game.</b></p>` : '';
    return `<div class="mp-kicker">The math</div><h2>Hand ${lh.handNumber} scored</h2>
      <table class="mp-result">${rows}</table>${boston}${over}
      <p>Score ${state.scores[0]} to ${state.scores[1]}. Chat is open.</p>
      <div class="mp-row">
      ${state.phase === 'handEnd' && state.isHost ? '<button class="mp-primary" data-next="hand">Deal next hand</button>' : ''}
      ${state.phase === 'gameOver' && state.isHost ? '<button class="mp-primary" data-next="again">Back to lobby</button>' : ''}
      ${!state.isHost ? '<p>Waiting on the host.</p>' : ''}</div>`;
  }

  /* Purpose: optional panels and the one action the server is waiting on. */
  function renderPanel() {
    const panel = el('mp-panel');
    const me = state.you;
    let html = '';
    let center = false;
    let panelKind = ''; // lobby gets a sheet, never the center card
    if (panelMode === 'reactions') {
      html = `<h2>React</h2><p>Reactions work during play. Free text stays closed until the hand ends.</p>
        <div class="mp-row">${REACTIONS.map((e) => `<button data-reaction="${e}" style="font-size:22px">${e}</button>`).join('')}</div>`;
    } else if (panelMode === 'last' && state.lastTrick) {
      html = `<h2>Last book</h2><p>${esc(state.lastTrick.winnerName)} took it${state.lastTrick.cut ? ' with a CUT' : ''}.</p>
        ${state.lastTrick.plays.map((p) => `<div class="mp-lobby-row"><span>${esc(p.name)}</span><b>${esc(p.card.label)}</b></div>`).join('')}`;
    } else if (panelMode === 'callout') {
      const used = (state.accusations || [])[me.team];
      html = `<h2>Call out a renege</h2><p>${used && used.used ? 'Your team already called one out this hand.'
        : 'Pick an opponent card. Proven, their team loses 3 books. Wrong, yours does.'}</p>
        ${(state.handTricks || []).map((t) => `<div class="mp-book"><b>Book ${t.n}</b><br>
          ${t.plays.map((p) => `<button data-call-seat="${p.seat}" data-call-n="${t.n}"
            class="${calloutPick.seat === p.seat && calloutPick.n === t.n ? 'picked' : ''}"
            ${p.seat % 2 === me.team || (used && used.used) ? 'disabled' : ''}>${esc(p.name)}: ${esc(p.card.label)}</button>`).join('')}</div>`).join('')}
        <div class="mp-row"><button class="mp-primary" data-call-confirm ${calloutPick.seat == null ? 'disabled' : ''}>Make the call</button></div>`;
      center = true;
    } else if (state.phase === 'lobby') { html = lobbyPanel(); panelKind = 'lobby'; }
    else if (state.phase === 'blind' && me.blindDecision === 'pending') {
      html = `<h2>Blind window</h2><p>Your team is down 100 or more. A blind bid is the whole team bid.</p>
        <div class="mp-grid five">${BLIND_VALUES.map((v) => `<button data-blind="${v}">${v}</button>`).join('')}</div>
        <div class="mp-row"><button data-look>Look at my cards</button></div>`;
    } else if (state.phase === 'bidding' && state.bidTurn === me.seat && !me.bid) {
      html = `<div class="mp-kicker">Hand ${state.handNumber}</div><h2>What you got?</h2>
        <div class="mp-grid">${Array.from({ length: me.hand.length }, (_, i) => `<button data-bid="${i + 1}">${i + 1}</button>`).join('')}</div>
        <div class="mp-row"><button data-bid-kind="nil">Nil</button>
        <button class="mp-primary" data-bid-kind="possible">2 and a Possible</button></div>`;
    } else if (state.phase === 'kitty' && state.kittyWinnerIdx === me.seat) {
      const dealer = kittyMode() === 'dealer';
      html = `<h2>Your kitty</h2><p>${dealer
        ? `Kitty cards: ${(me.kittyCards || []).map((c) => esc(c.label)).join(' · ')}. Tap up to 2 hand cards to trade.`
        : 'Tap exactly 4 cards in your hand to put back.'}</p>
        <div class="mp-row"><button class="mp-primary" data-kitty-confirm
        ${!dealer && kittyPicks.size !== 4 ? 'disabled' : ''}>${dealer
          ? (kittyPicks.size ? `Trade ${kittyPicks.size}` : 'Keep my hand') : `Put back ${kittyPicks.size} of 4`}</button></div>`;
    } else if (['handEnd', 'gameOver'].includes(state.phase)) { html = scorePanel(); center = true; }

    panel.hidden = !html;
    panel.className = center ? 'center' : panelKind;
    root.dataset.panel = !html ? '' : center ? 'center' : panelKind || 'action';
    panel.innerHTML = html;
    scene.setHostVisible(!center);
    if (!html) return;

    panel.querySelectorAll('[data-reaction]').forEach((b) => b.addEventListener('click', () => {
      panelMode = null; send({ type: 'reaction', emoji: b.dataset.reaction });
    }));
    panel.querySelectorAll('[data-bid]').forEach((b) => b.addEventListener('click',
      () => send({ type: 'bid', bidKind: 'num', bidValue: Number(b.dataset.bid) })));
    panel.querySelectorAll('[data-bid-kind]').forEach((b) => b.addEventListener('click',
      () => send({ type: 'bid', bidKind: b.dataset.bidKind })));
    panel.querySelectorAll('[data-blind]').forEach((b) => b.addEventListener('click',
      () => send({ type: 'blindDeclare', value: Number(b.dataset.blind) })));
    const look = panel.querySelector('[data-look]');
    if (look) look.addEventListener('click', () => send({ type: 'blindLook' }));
    const kitty = panel.querySelector('[data-kitty-confirm]');
    if (kitty) kitty.addEventListener('click', () => send({
      type: kittyMode() === 'dealer' ? 'kittySwap' : 'kittyDiscard', cardIds: [...kittyPicks] }));
    panel.querySelectorAll('[data-next]').forEach((b) => b.addEventListener('click',
      () => send({ type: b.dataset.next === 'hand' ? 'nextHand' : 'playAgain' })));
    panel.querySelectorAll('[data-call-seat]').forEach((b) => b.addEventListener('click', () => {
      calloutPick = { seat: Number(b.dataset.callSeat), n: Number(b.dataset.callN) }; render(state);
    }));
    const confirm = panel.querySelector('[data-call-confirm]');
    if (confirm) confirm.addEventListener('click', () => {
      panelMode = null;
      send({ type: 'callOut', accusedSeat: calloutPick.seat, trickN: calloutPick.n });
      calloutPick = { seat: null, n: null };
    });
    // Lobby controls, present only in that panel.
    const kittySelect = panel.querySelector('#mp-kitty');
    if (kittySelect) {
      kittySelect.value = kittyMode();
      kittySelect.addEventListener('change', () => send({ type: 'setSettings', settings: { kitty: kittySelect.value } }));
      const format = panel.querySelector('#mp-format');
      format.value = state.settings.gameFormat === 'bestOf7' ? 'bestOf7' : String(state.settings.targetScore);
      format.addEventListener('change', () => send({ type: 'setSettings', settings: format.value === 'bestOf7'
        ? { gameFormat: 'bestOf7' } : { gameFormat: 'points', targetScore: Number(format.value) } }));
      const deuce = panel.querySelector('#mp-jjdd-deuce');
      if (deuce) {
        deuce.value = state.settings.jjddDeuceHigh === 'diamond' ? 'diamond' : 'spade';
        deuce.addEventListener('change', () => send({
          type: 'setSettings', settings: { jjddDeuceHigh: deuce.value } }));
      }
      panel.querySelectorAll('[data-rule]').forEach((input) => input.addEventListener('change',
        () => send({ type: 'setSettings', settings: { [input.dataset.rule]: input.checked } })));
      panel.querySelectorAll('[data-lobby]').forEach((b) => b.addEventListener('click', () => {
        // The host's Start tap is the gesture fullscreen requires; ask
        // then, and only then, so a player who leaves fullscreen mid
        // match is never re-asked by the game.
        if (b.dataset.lobby === 'start') askFullscreen();
        send({ type: b.dataset.lobby === 'bot' ? 'addBot' : 'startGame' });
      }));
      panel.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click',
        () => send({ type: 'removeBot', playerId: b.dataset.remove })));
      panel.querySelectorAll('[data-avatar-pick]').forEach((b) => b.addEventListener('click', () => {
        pendingAvatar = b.dataset.avatarPick;
        send({ type: 'setAvatar', avatar: pendingAvatar });
      }));
    }
  }

  /* Purpose: draw one server state. No state is invented or cached as truth. */
  function render(nextState) {
    if (!nextState) return;
    const prevState = roomCode === nextState.code ? state : null;
    if (roomCode !== nextState.code) {
      roomCode = nextState.code; selected = null; kittyPicks = new Set();
      panelMode = null; calloutPick = { seat: null, n: null }; reactionKey = ''; bostonKey = ''; pendingAvatar = null;
      heardCues = new Set();
      soundTimers.forEach((timer) => clearTimeout(timer)); soundTimers = [];
    }
    state = nextState;
    if (selected && !(state.you.legal || []).includes(selected)) selected = null;
    // Save a table pick only when server state wears it. A race that
    // gave the look to somebody else clears the ask with no save.
    if (pendingAvatar && state.you.avatar === pendingAvatar) {
      try { window.localStorage.setItem(AVATAR_STORAGE_KEY, pendingAvatar); } catch { /* private mode */ }
      pendingAvatar = null;
    } else if (pendingAvatar && state.players.some((p) => p.seat !== state.you.seat
      && p.avatar === pendingAvatar)) pendingAvatar = null;
    const rotated = rotateState(state);
    renderTop();
    renderPlates(rotated);
    el('mp-banner').textContent = bannerText();
    scene.setAvatars(rotated.byRelative.map((p) => p ? avatarOf(p) : null));
    scene.setSeatsVisible(rotated.byRelative.map((p, rel) => p ? rel : null).filter((v) => v != null));
    scene.setHeldCounts(rotated.byRelative);
    const active = state.phase === 'playing' ? state.currentTurn
      : state.phase === 'bidding' ? state.bidTurn
        : state.phase === 'kitty' ? state.kittyWinnerIdx : null;
    scene.setActiveSeat(active == null ? null : relativeSeat(state.you.seat, active));
    const showingLast = state.phase === 'playing' && !(state.trick || []).length
      && rotated.lastTrick && state.currentTurn == null;
    if (showingLast) {
      scene.setTrick(rotated.lastTrick.plays, rotated.lastTrick.winnerSeat, rotated.lastTrick.cut, 'multiplayer');
      const key = `${state.handNumber}:${(state.tricksWon || []).reduce((a, b) => a + b, 0)}:${state.lastTrick.winnerSeat}`;
      if (rotated.lastTrick.cut && reactionKey !== key) {
        reactionKey = key;
        // The cut belongs to its winner alone, at their relative seat.
        const winner = rotated.byRelative[rotated.lastTrick.winnerSeat];
        if (winner) scene.reactAvatar('cut', rotated.lastTrick.winnerSeat, avatarOf(winner), REACTION_MS);
      }
    } else scene.setTrick(rotated.trick, null, false, 'multiplayer');
    if (['handEnd', 'gameOver'].includes(state.phase) && state.lastHand
      && state.lastHand.bostonTeam != null) {
      const key = `${state.code}:${state.lastHand.handNumber}`;
      if (bostonKey !== key) {
        bostonKey = key;
        // Bertha Boston art shows only when Bertha truly won and is not
        // self. Any other Boston focuses a winner and dims the losers.
        const winners = state.players.filter((p) => p.team === state.lastHand.bostonTeam);
        const bertha = winners.find((p) => avatarOf(p) === 'bertha' && p.seat !== state.you.seat);
        const star = bertha || winners.find((p) => p.seat !== state.you.seat) || winners[0];
        if (star) scene.reactAvatar('boston', relativeSeat(state.you.seat, star.seat),
          avatarOf(star), BOSTON_MS, { dimSeats: state.players
            .filter((p) => p.team !== state.lastHand.bostonTeam && p.seat !== state.you.seat)
            .map((p) => relativeSeat(state.you.seat, p.seat)) });
      }
    }
    // Sound last, from the diff alone. Seen keys make a re-render, a
    // view toggle, or a reconnect replay quiet; timers check mute at
    // play time inside playSound, so muting mid rake silences the rake.
    for (const event of soundEventsFor(prevState, state)) {
      if (heardCues.has(event.key)) continue;
      heardCues.add(event.key);
      if (event.delayMs) soundTimers.push(setTimeout(() => playSound(event.cue), event.delayMs));
      else playSound(event.cue);
    }
    renderHand();
    renderPanel();
    root.dataset.room = state.code;
    root.dataset.viewerSeat = state.you.seat;
    root.dataset.partnerSeat = rotated.byRelative[2] ? rotated.byRelative[2].seat : '';
  }

  return { render, resize, diagnostics: scene.diagnostics };
}
