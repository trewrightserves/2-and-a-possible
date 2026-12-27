/*
 * app.js: browser controls for the playable table.
 *
 * Parts: state polling, score and seat plates, bidding and score panels,
 * the tappable hand fan, and human actions posted to the table server.
 * How to test: play a hand at phone size, plus the screenshot scenarios.
 *
 * Module purpose: show the server state honestly and send only human intent.
 * No rule lives here. Legal cards, bids, books, and scores arrive from the
 * real engine through the server.
 * Flow: poll state, render what changed, tap a legal card to lift it, tap it
 * again or press Play card to send it.
 * Invariants: YOUR TURN shows only on the human turn, illegal cards never post,
 * the server sorted hand order and card ids never change here, no card is
 * rotated into the screen edge, and the fan stays above the 3D canvas so the
 * Host cutout cannot block a tap. A lost 3D room never takes the cards away.
 * Test location: test/table-integration-test.js for rules, screenshots for this surface.
 */

import { collectDelayMs, createTableView } from './scene.js';
import { cardImageUrl, rankText, SUIT_GLYPH } from './cards.js';
import { playSound, setMuted, wakeSound } from './sound.js';

const POLL_MS = 280;
const THROW_MS = 270;
// Music modes, mirroring Classic: instrumentals while gathering on the
// settings screen, full songs in every phase of a running hand. The
// player itself is /music-player.js; it arms on the first tap, so this
// page only has to say which playlist fits the moment.
const MUSIC_GAME_PHASES = ['blind', 'bidding', 'kitty', 'playing', 'trickPause', 'handEnd', 'gameOver'];
// Fan geometry. A 390px phone cannot give 13 cards a thumb each in one row:
// one row lands near 26px a strip no matter how the card shrinks. Eight or
// more cards on a narrow upright phone therefore use two straight tiers,
// which trades room height for roughly 46 to 51px of exposed card a thumb.
const FAN_EDGE_PX = 6; // clear screen edge on both sides, before safe areas
const FAN_SUIT_GAP_PX = 10; // extra air where the sorted suit group changes
const FAN_TWO_TIER_MAX_WIDTH_PX = 620;
const FAN_TWO_TIER_MIN_CARDS = 8; // seven fit one row, eight already pinch
const FAN_BACK_TIER_RISE_PX = 52; // exposed back tier: rank, suit, and thumb room
const FAN_LEGAL_LIFT_PX = 12;
const FAN_SELECTED_LIFT_PX = 26;
const FAN_CARD_HEIGHT_RATIO = 1.4; // the 360 by 504 card face in cards.js
const FAN_MAX_STEP_RATIO = 0.78; // short rows stay a hand, not a scattered shelf
const SHORT_SCREEN_MAX_HEIGHT_PX = 560; // a phone on its side, not a tablet
const SUIT_NAMES = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs', J: 'Spades' };
const SEAT_SHORT_NAMES = ['You', 'June Bug', 'Bertha', 'Peaches'];
const PACES = ['relaxed', 'table', 'fast'];
const PACE_LABELS = { relaxed: 'Relaxed', table: 'Table', fast: 'Fast' };
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const els = Object.fromEntries(
  ['scene', 'score-us', 'score-them', 'bags-us', 'bags-them', 'hand-label', 'plates',
    'banner', 'notice', 'status', 'panel', 'fan', 'fan-actions', 'play-selected', 'classic', 'fullscreen', 'toast',
    'sound', 'pace', 'last-trick', 'help', 'scores', 'sheet', 'moment', 'talk', 'confetti', 'trick-review',
    'scene-fallback']
    .map((id) => [id, document.getElementById(id)]));
let view;
try {
  view = createTableView(els.scene);
} catch {
  // No WebGL is a room problem, not a game problem. The DOM hand, trick
  // label, plates, and panels below still run the whole table.
  view = emptyTableView();
  showSceneFallback(true);
}
let state = null;
let stateKey = '';
let selectedId = null;
let toastTimer = null;
let momentTimer = null;
let talkTimer = null;
let soundMuted = false;
let reviewOpen = false;
let celebratedKey = '';
let actionBusy = false;
let throwing = false;
let sheetMode = null;
let settingsOpen = false;
let kittyPicks = new Set();
let kittyKey = '';
let pollTimer = null;
let pollBusy = false;
// Production defaults, changed only on the settings screen before a deal.
let chosenSettings = { targetScore: 500, gameFormat: 'points', jjdd: false,
  jjddDeuceHigh: 'spade', kitty: 'off', firstHandBidsItself: false, blindBids: false };

/* Purpose: the top of the JJDD trump order in plain words. Only the exact
 * word diamond swaps the deuces, the same way the engine reads it. This
 * names the order for the player. It never ranks a card. */
function jjddOrderText(high) {
  return high === 'diamond'
    ? 'Big Joker, Little Joker, 2 of Diamonds, 2 of Spades, then the Ace'
    : 'Big Joker, Little Joker, 2 of Spades, 2 of Diamonds, then the Ace';
}

/* Purpose: stand in for the 3D room when WebGL cannot start at all. Every
 * method the app calls is here, so play continues on the DOM table alone. */
function emptyTableView() {
  return {
    setTrick() {}, setActiveSeat() {}, setHeldCounts() {}, focus() {}, react() {},
    setHostVisible() {}, resize() {},
  };
}

/* Purpose: show or hide the plain felt that replaces a lost 3D room. */
function showSceneFallback(show) {
  els['scene-fallback'].hidden = !show;
  document.body.classList.toggle('scene-lost', show);
}

/* Purpose: escape server text before it enters a panel. */
function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/* Purpose: show a short error or note without covering the trick for long. */
function toast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, 2600);
}

/* Purpose: name a big table moment briefly, never long enough to hide the trick. */
function moment(text, ms = 1250) {
  els.moment.textContent = text;
  els.moment.hidden = false;
  els.moment.classList.remove('show');
  void els.moment.offsetWidth; // restart the quiet rise each time
  els.moment.classList.add('show');
  clearTimeout(momentTimer);
  momentTimer = setTimeout(() => { els.moment.hidden = true; }, ms);
}

/* Purpose: one authored line of table talk. The cast reacts, the rules do not move. */
function talk(text, ms = 2100) {
  els.talk.textContent = text;
  els.talk.hidden = false;
  clearTimeout(talkTimer);
  talkTimer = setTimeout(() => { els.talk.hidden = true; }, ms);
}

/* Purpose: gold confetti for a Boston, plain DOM so it can never block a button. */
function confetti() {
  if (REDUCED) return;
  els.confetti.innerHTML = '';
  const colors = ['#e9b84f', '#ffd166', '#f6ead2', '#c8922e', '#4fb3a9'];
  for (let i = 0; i < 70; i++) {
    const piece = document.createElement('span');
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.animationDelay = `${Math.random() * 0.7}s`;
    piece.style.animationDuration = `${1.8 + Math.random() * 1.4}s`;
    piece.style.setProperty('--drift', `${(Math.random() - 0.5) * 130}px`);
    piece.style.setProperty('--spin', `${360 + Math.random() * 540}deg`);
    els.confetti.appendChild(piece);
  }
  setTimeout(() => { els.confetti.innerHTML = ''; }, 4200);
}

/* Purpose: throw the tapped DOM card toward the trick before the 3D card lands. */
function throwCard(cardId, done) {
  if (throwing) return;
  throwing = true;
  const source = els.fan.querySelector(`[data-card-id="${cardId}"]`);
  if (!source || REDUCED) { throwing = false; done(); return; }
  const box = source.getBoundingClientRect();
  const clone = source.cloneNode(true);
  clone.className = 'thrown-card';
  clone.style.left = `${box.left}px`;
  clone.style.top = `${box.top}px`;
  clone.style.width = `${box.width}px`;
  clone.style.bottom = 'auto'; // the fan tier anchored it; the throw flies by top
  document.body.appendChild(clone);
  source.style.visibility = 'hidden';
  requestAnimationFrame(() => {
    clone.style.transform = `translate(${window.innerWidth / 2 - box.left - box.width / 2}px, `
      + `${window.innerHeight * 0.56 - box.top}px) scale(0.72) rotate(3deg)`;
  });
  setTimeout(() => { throwing = false; done(); setTimeout(() => clone.remove(), 90); }, THROW_MS);
}

/* Purpose: post one human action and render the state the server returns. */
async function post(path, body = {}) {
  if (actionBusy) return; // duplicate taps and animation input never stack actions
  actionBusy = true;
  try {
    const response = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!data.ok && data.error) toast(data.error);
    if (data.state) render(data.state, true);
  } catch {
    toast('The table did not answer. Try again in a moment.');
  } finally { actionBusy = false; }
}

/* Purpose: say whether the human must bid or play right now. */
function humanActive(s) {
  return (s.phase === 'bidding' && s.bidTurn === 0)
    || (s.phase === 'playing' && s.currentTurn === 0)
    || (s.phase === 'blind' && s.blindDecision === 'pending')
    || (s.phase === 'kitty' && s.kittyWinnerIdx === 0);
}

/* Purpose: name the suit a card plays as. The server sends the trump flag,
 * so a joker or a JJDD deuce reads as Spades without this file relearning
 * one House Rule. */
function effectiveSuit(card) {
  return card.trump ? 'S' : card.suit;
}

/*
 * Purpose: one plain line for the trick on the felt: suit led, and the winner
 * when the state honestly knows one. A finished trick carries winnerSeat
 * from the engine. A live trick only names a winner if the server sends
 * trickWinnerSeat or currentWinnerSeat, because ranking jokers and JJDD
 * deuces here would copy engine rules into the browser and drift from them.
 * Returns null when no card is down.
 */
function trickSummary(s) {
  const paused = s.phase === 'trickPause' && s.lastTrick;
  const plays = paused ? s.lastTrick.plays : s.trick;
  if (!plays || !plays.length) return null;
  const ledSuit = (paused && s.lastTrick.ledSuit) || s.ledSuit
    || effectiveSuit(plays[0].card);
  const winnerSeat = paused ? s.lastTrick.winnerSeat
    : (s.trickWinnerSeat ?? s.currentWinnerSeat ?? null);
  let text = `${SUIT_GLYPH[ledSuit] || ''} ${SUIT_NAMES[ledSuit] || ledSuit} led`;
  if (paused && winnerSeat !== null && winnerSeat !== undefined) {
    text += ` · ${SEAT_SHORT_NAMES[winnerSeat]} ${winnerSeat === 0 ? 'take' : 'takes'} it`;
    if (s.lastTrick.cut) text += ' · Cut';
  } else if (winnerSeat !== null && winnerSeat !== undefined) {
    text += ` · ${SEAT_SHORT_NAMES[winnerSeat]} winning`;
  } else {
    text += ` · ${plays.length} ${plays.length === 1 ? 'card' : 'cards'} down`;
  }
  return { text, ledSuit, winnerSeat };
}

/* Purpose: draw the score bar, the four seat plates, and the two state lines.
 * Status lives at the top and only during play, so a scored hand never wears
 * a stale spades pill. The notice under the trick carries the trick line, or
 * the server notice, never a second copy of the turn banner. */
function renderChrome(s) {
  els['score-us'].textContent = s.scores[0];
  els['score-them'].textContent = s.scores[1];
  els['bags-us'].textContent = s.bags[0] ? `${s.bags[0]} ${s.bags[0] === 1 ? 'bag' : 'bags'}` : '';
  els['bags-them'].textContent = s.bags[1] ? `${s.bags[1]} ${s.bags[1] === 1 ? 'bag' : 'bags'}` : '';
  els['hand-label'].textContent = ['handEnd', 'gameOver'].includes(s.phase) && s.lastHand
    ? `Hand ${s.lastHand.handNumber} scored`
    : !s.handNumber ? 'Solo Table Preview'
      : s.settings && s.settings.gameFormat === 'bestOf7'
        ? `Hand ${s.handNumber} · Rounds ${(s.roundsWon || [0, 0]).join('-')}`
        : `Hand ${s.handNumber} · To ${s.targetScore}`;
  els.plates.innerHTML = !s.handNumber ? '' : s.players.map((player) => {
    const bits = [];
    if (player.bidLabel) bits.push(`Bid ${player.bidLabel}`);
    bits.push(`${player.books} ${player.books === 1 ? 'book' : 'books'}`);
    if (player.seat === s.dealerIdx) bits.push('Dealer');
    if (player.isBot) bits.push(`${player.cardCount} ${player.cardCount === 1 ? 'card' : 'cards'}`);
    const partner = player.seat === 2 ? ' <span class="partner">Partner</span>' : '';
    return `<div class="plate ${player.team === 0 ? 'gold' : 'teal'} ${s.activeSeat === player.seat ? 'active' : ''}"
      data-seat="${player.seat}"${s.activeSeat === player.seat ? ' aria-current="true"' : ''}>
      <div class="name">${esc(player.name)}${partner}</div>
      <div class="meta">${esc(bits.join(' · '))}</div></div>`;
  }).join('');
  els.banner.hidden = !humanActive(s);
  els.banner.textContent = { bidding: 'YOUR BID', blind: 'BLIND CALL', kitty: 'THE KITTY' }[s.phase] || 'YOUR TURN';

  const inPlay = ['playing', 'trickPause'].includes(s.phase);
  const teamLine = (team) => {
    const players = s.players.filter((player) => player.team === team);
    const books = players.reduce((sum, player) => sum + player.books, 0);
    const bid = players.reduce((sum, player) => sum + (player.bid
      ? (player.bid.kind === 'possible' ? 2 : (player.bid.value || 0)) : 0), 0);
    return bid ? `${books} of ${bid}` : `${books}`;
  };
  els.status.textContent = inPlay
    ? `♠ ${s.spadesBroken ? 'broken' : 'not broken'} · Us ${teamLine(0)} · Them ${teamLine(1)} books`
      + `${s.selfBidHand ? ' · Bids itself' : ''}`
    : '';
  els.status.hidden = !inPlay;

  const summary = trickSummary(s);
  const quiet = ['lobby', 'handEnd', 'gameOver'].includes(s.phase);
  let notice = '';
  if (!quiet && summary) notice = summary.text;
  else if (!quiet && s.phase === 'playing' && s.currentTurn === 0) notice = 'You lead';
  else if (!quiet && !humanActive(s)) notice = s.notice || '';
  els.notice.textContent = notice;
  els.notice.hidden = !notice;
  if (summary && notice === summary.text) {
    els.notice.dataset.ledSuit = summary.ledSuit;
    if (summary.winnerSeat === null || summary.winnerSeat === undefined) {
      delete els.notice.dataset.winnerSeat;
    } else els.notice.dataset.winnerSeat = String(summary.winnerSeat);
  } else {
    delete els.notice.dataset.ledSuit;
    delete els.notice.dataset.winnerSeat;
  }
}

/* Purpose: name the sorted group a card sits in. Trump cards group with the
 * spades because that is where the server sorted them. */
function fanGroup(card) {
  return effectiveSuit(card);
}

/*
 * Purpose: split a big hand into a back tier and a front tier. A suit
 * boundary at the middle wins, so a suit stays together when it can, but
 * only when it costs no strip width at all: neither tier may grow past a
 * plain even split. A thumb sized strip beats a pure suit row every time.
 */
function splitFanTiers(cards) {
  const even = Math.ceil(cards.length / 2);
  let split = even;
  let bestDistance = Infinity;
  for (let k = 1; k < cards.length; k++) {
    if (fanGroup(cards[k - 1]) === fanGroup(cards[k])) continue;
    if (Math.max(k, cards.length - k) > even) continue;
    const distance = Math.abs(k - cards.length / 2);
    if (distance < bestDistance) { bestDistance = distance; split = k; }
  }
  return [cards.slice(0, split), cards.slice(split)];
}

/*
 * Purpose: place one tier of cards inside the fan width. Cards stay straight,
 * because a rotated end card is the one that clips, and the first and last
 * cards keep the full edge margin. Suit changes earn extra air out of the
 * step, never out of the margins. Returns one spot per card: left edge and
 * the strip the next card leaves exposed, the last card whole.
 */
function layoutFanTier(cards, width, cardW) {
  if (!cards.length) return [];
  const gaps = cards.slice(1).map((card, i) => (fanGroup(card) !== fanGroup(cards[i])
    ? FAN_SUIT_GAP_PX : 0));
  const gapTotal = gaps.reduce((sum, gap) => sum + gap, 0);
  const room = Math.max(0, width - FAN_EDGE_PX * 2 - cardW - gapTotal);
  const step = cards.length > 1
    ? Math.min(cardW * FAN_MAX_STEP_RATIO, room / (cards.length - 1)) : 0;
  const total = cardW + gapTotal + step * Math.max(0, cards.length - 1);
  let left = (width - total) / 2;
  return cards.map((card, index) => {
    const spot = { left, strip: index < cards.length - 1 ? step + gaps[index] : cardW };
    left += step + (gaps[index] || 0);
    return spot;
  });
}

/*
 * Purpose: lay out the human hand so every card keeps a real thumb strip.
 * The server already sorted the hand, trump first, and that order and every
 * card id pass through untouched. Narrow upright phones get two tiers from
 * eight cards up, sixteen kitty cards included. A phone on its side has the
 * width for one row and spends its height on the trick instead. Geometry
 * rides in data attributes so a test can measure strips without guessing.
 * One tap lifts a card for a clear look in any phase. On your turn a second
 * tap, or Play card, sends a legal card and nothing else.
 */
function renderFan(s) {
  const cards = s.yourHand;
  const width = els.fan.clientWidth || window.innerWidth;
  const short = window.innerHeight <= SHORT_SCREEN_MAX_HEIGHT_PX
    && window.innerWidth > window.innerHeight;
  const twoTiers = !short && width <= FAN_TWO_TIER_MAX_WIDTH_PX
    && cards.length >= FAN_TWO_TIER_MIN_CARDS;
  const tiers = twoTiers ? splitFanTiers(cards) : [cards];
  const cardW = short ? 64
    : twoTiers ? Math.min(76, Math.max(66, width * 0.19))
      : width <= FAN_TWO_TIER_MAX_WIDTH_PX ? Math.min(84, Math.max(72, width * 0.215))
        : 92;
  // The fan owns its height, so panels and plates follow the hand: tall for
  // two tiers, lower as cards leave, small when the hand is gone.
  const fanHeight = !cards.length ? 72
    : Math.round(6 + cardW * FAN_CARD_HEIGHT_RATIO
      + (twoTiers ? FAN_BACK_TIER_RISE_PX : 0) + FAN_LEGAL_LIFT_PX + 6);
  document.documentElement.style.setProperty('--fan-height', `${fanHeight}px`);
  const legal = new Set(s.legalIds);
  const yourPlay = s.phase === 'playing' && s.currentTurn === 0;
  if (selectedId && (!cards.some((card) => card.id === selectedId)
    || (yourPlay && !legal.has(selectedId)))) selectedId = null;
  els.fan.innerHTML = '';
  els.fan.dataset.layout = twoTiers ? 'two-tiers' : 'one-row';
  els.fan.dataset.cardCount = String(cards.length);
  els.fan.dataset.cardWidth = cardW.toFixed(1);
  els.fan.setAttribute('aria-label', cards.length
    ? `Your cards, ${cards.length} cards${twoTiers ? ', two rows' : ''}. Tap a card to lift it.`
    : 'Your cards');
  let minStrip = Infinity;
  let order = 0;
  tiers.forEach((tier, tierIndex) => {
    const spots = layoutFanTier(tier, width, cardW);
    const backTier = twoTiers && tierIndex === 0;
    tier.forEach((card, index) => {
      const button = document.createElement('button');
      const isLegal = yourPlay && legal.has(card.id);
      const lifted = selectedId === card.id ? FAN_SELECTED_LIFT_PX
        : (isLegal ? FAN_LEGAL_LIFT_PX : 0);
      minStrip = Math.min(minStrip, spots[index].strip);
      button.type = 'button';
      button.className = 'fan-card'
        + (isLegal ? ' legal' : '')
        + (yourPlay && !legal.has(card.id) ? ' dim' : '')
        + (selectedId === card.id ? ' selected' : '');
      button.style.width = `${cardW}px`;
      button.style.left = `${spots[index].left}px`;
      button.style.bottom = `${6 + (backTier ? FAN_BACK_TIER_RISE_PX : 0)}px`;
      button.style.zIndex = selectedId === card.id ? 60 : (backTier ? index + 1 : 20 + index);
      button.style.transform = `translateY(${-lifted}px)`;
      button.dataset.cardId = card.id;
      button.dataset.tier = backTier ? 'back' : 'front';
      button.dataset.order = String(order);
      button.dataset.left = spots[index].left.toFixed(1);
      button.dataset.strip = spots[index].strip.toFixed(1);
      button.dataset.suitGroup = fanGroup(card);
      order += 1;
      button.setAttribute('aria-label', `${card.label || `${rankText(card.rank)} of ${SUIT_NAMES[card.suit] || card.suit}`}${yourPlay ? (legal.has(card.id) ? ', legal to play' : ', not legal now') : ''}`);
      button.setAttribute('aria-pressed', String(selectedId === card.id));
      button.innerHTML = `<img alt="" draggable="false" src="${cardImageUrl(card)}">`;
      /* Purpose: first tap lifts the card, a second tap plays it on your turn
       * or sets it back down when you were only looking. */
      button.addEventListener('click', () => {
        if (throwing || actionBusy) return;
        if (yourPlay && !legal.has(card.id)) {
          toast(s.trick.length ? 'You have to follow suit if you can.' : 'Spades are not broken yet.');
          return;
        }
        if (selectedId === card.id && yourPlay) {
          selectedId = null; wakeSound(); playSound('card');
          throwCard(card.id, () => post('/table/api/play', { cardId: card.id }));
          return;
        }
        selectedId = selectedId === card.id ? null : card.id;
        render(state, true);
        const again = els.fan.querySelector(`[data-card-id="${card.id}"]`);
        if (again && document.activeElement === document.body) again.focus();
      });
      /* Purpose: arrow keys walk the hand in sorted order, Home and End jump. */
      button.addEventListener('keydown', (event) => {
        const all = [...els.fan.querySelectorAll('.fan-card')];
        const at = all.indexOf(button);
        const target = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[event.key];
        if (target === undefined || !all[target]) return;
        event.preventDefault();
        all[target].focus();
      });
      els.fan.appendChild(button);
    });
  });
  els.fan.dataset.minStrip = cards.length ? minStrip.toFixed(1) : '';
  const chosen = cards.find((card) => card.id === selectedId);
  els['fan-actions'].hidden = !(yourPlay && chosen && legal.has(chosen.id));
  // The Play card button is the turn banner said louder: while it shows,
  // the banner steps aside, so the strip above the hand holds one voice
  // and the banner never crowds your plate or the button.
  if (!els['fan-actions'].hidden) els.banner.hidden = true;
  if (chosen) els['play-selected'].setAttribute('aria-label', `Play ${chosen.label || 'the lifted card'}`);
}

/* Purpose: one readable score line per team, math included. */
function scoreRow(s, team) {
  const r = s.lastHand.results[team];
  const names = team === 0 ? 'You + Bertha' : 'June Bug + Peaches';
  const bits = [`Bid ${r.teamBid}`, `${r.teamTricks} books`];
  if (r.set) bits.push('Set');
  if (r.bagsEarned) bits.push(`${r.bagsEarned} sandbags`);
  if (r.bagPenalty) bits.push(`minus ${r.bagPenalty} bags`);
  if (r.nilAdj) bits.push(`Nil ${r.nilAdj > 0 ? 'plus' : 'minus'} ${Math.abs(r.nilAdj)}`);
  if (r.possibleAdj) bits.push(`Possible ${r.possibleAdj > 0 ? 'plus' : 'minus'} ${Math.abs(r.possibleAdj)}`);
  if (r.blindAdj) bits.push(`Blind double plus ${r.blindAdj}`);
  if (r.selfBid) bits.push('Bids itself');
  bits.push(`Total ${s.scores[team]}`);
  return `<div class="score-row ${team === 0 ? 'gold' : 'teal'}">
    <span>${names}</span><strong>${r.total > 0 ? '+' : ''}${r.total}</strong>
    <span class="detail">${esc(bits.join(' · '))}</span></div>`;
}


/* Purpose: settings screen. Only rules the solo engine truly runs are offered. */
function settingsPanel(panel) {
  const c = chosenSettings;
  const format = c.gameFormat === 'bestOf7' ? 'bestOf7' : String(c.targetScore);
  const toggle = (key, label, note) => `<label class="rule"><span><strong>${label}</strong><small data-rule-note="${key}">${note}</small></span>
    <input type="checkbox" data-rule="${key}" ${c[key] ? 'checked' : ''}></label>`;
  panel.className = 'center settings';
  panel.innerHTML = `<div class="kicker">Solo Table Preview · You and the bots</div>
    <h1>2 and a Possible</h1>
    <p>Bertha across, June Bug and Peaches talking. Set the table, then deal.</p>
    <label class="rule"><span><strong>Match</strong><small>Points race or first to 4 rounds</small></span>
      <select id="set-format">${[['250','To 250'],['350','To 350'],['500','To 500'],['750','To 750'],['bestOf7','Best of 7']]
        .map(([v,l]) => `<option value="${v}" ${format === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    ${toggle('jjdd','Joker Joker Deuce Deuce', jjddOrderText(c.jjddDeuceHigh))}
    <label class="rule"><span><strong>Which deuce is high?</strong><small id="jjdd-deuce-note">${c.jjdd ? `At this table: ${jjddOrderText(c.jjddDeuceHigh)}` : 'Turn on Joker Joker Deuce Deuce to pick'}</small></span>
      <select id="set-jjdd-deuce" aria-label="Which JJDD deuce is high" ${c.jjdd ? '' : 'disabled'}>${[['spade','2 of Spades'],['diamond','2 of Diamonds']]
        .map(([v,l]) => `<option value="${v}" ${c.jjddDeuceHigh === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <label class="rule"><span><strong>Kitty</strong><small>High bidder 4, or dealer trades 2</small></span>
      <select id="set-kitty">${[['off','Off'],['highbidder','High bidder'],['dealer','Dealer']]
        .map(([v,l]) => `<option value="${v}" ${c.kitty === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    ${toggle('firstHandBidsItself','First Hand Bids Itself','Hand 1 scores what it takes')}
    ${toggle('blindBids','Blind Bids','Down 100, call it before you look')}
    <button class="primary" id="start" type="button">Deal me in</button>
    <div class="fine">Renege Call Outs live in multiplayer rooms. These solo bots follow suit.</div>`;
  panel.hidden = false;
  /* Purpose: keep chosen rules without rerendering under the player's finger. */
  /* Purpose: keep the deuce selector and its order words on the choice just
   * made, in place, so the panel never rerenders under the player's finger. */
  const showJjddChoice = () => {
    panel.querySelector('#set-jjdd-deuce').disabled = !chosenSettings.jjdd;
    panel.querySelector('[data-rule-note="jjdd"]').textContent =
      jjddOrderText(chosenSettings.jjddDeuceHigh);
    panel.querySelector('#jjdd-deuce-note').textContent = chosenSettings.jjdd
      ? `At this table: ${jjddOrderText(chosenSettings.jjddDeuceHigh)}`
      : 'Turn on Joker Joker Deuce Deuce to pick';
  };
  panel.querySelectorAll('[data-rule]').forEach((input) => input.addEventListener('change',
    () => { chosenSettings[input.dataset.rule] = input.checked; showJjddChoice(); }));
  panel.querySelector('#set-jjdd-deuce').addEventListener('change', (e) => {
    chosenSettings.jjddDeuceHigh = e.target.value; showJjddChoice();
  });
  panel.querySelector('#set-kitty').addEventListener('change',
    (e) => { chosenSettings.kitty = e.target.value; });
  panel.querySelector('#set-format').addEventListener('change', (e) => {
    if (e.target.value === 'bestOf7') chosenSettings.gameFormat = 'bestOf7';
    else { chosenSettings.gameFormat = 'points'; chosenSettings.targetScore = Number(e.target.value); }
  });
  panel.querySelector('#start').addEventListener('click', () => {
    settingsOpen = false; wakeSound(); playSound('collect');
    askFullscreen(); // the deal-in tap is the gesture fullscreen requires
    post('/table/api/start', { settings: chosenSettings });
  });
}

/* Purpose: blind call before cards show, or kitty picks with exact counts. */
function specialPanel(s, panel) {
  if (s.phase === 'blind' && s.blindDecision === 'pending') {
    panel.className = 'center';
    panel.innerHTML = `<div class="kicker">Down 100 or more</div><h2>Call it blind?</h2>
      <p>Your cards stay face down. A blind team bid pays double if you make it. Bertha is covered.</p>
      <div class="bid-grid blind-grid">${[6,7,8,9,10].map((n) => `<button type="button" data-blind="${n}">${n}</button>`).join('')}</div>
      <button class="primary" id="blind-look" type="button">Look at my cards</button>`;
    panel.hidden = false;
    panel.querySelectorAll('[data-blind]').forEach((b) => b.addEventListener('click',
      () => post('/table/api/blind', { value: Number(b.dataset.blind) })));
    panel.querySelector('#blind-look').addEventListener('click', () => post('/table/api/blind', { action: 'look' }));
    return true;
  }
  if (s.phase === 'kitty' && s.kittyWinnerIdx === 0) {
    const dealer = s.settings && s.settings.kitty === 'dealer';
    const need = dealer ? 2 : 4;
    const key = `${s.handNumber}:${s.yourHand.map((c) => c.id).join(',')}`;
    if (key !== kittyKey) { kittyKey = key; kittyPicks = new Set(); }
    panel.className = 'center kitty-panel';
    panel.innerHTML = `<div class="kicker">${dealer ? "Dealer's Kitty" : 'High bidder kitty'}</div>
      <h2>${dealer ? 'Trade up to 2 cards' : 'Put back exactly 4'}</h2>
      ${dealer && s.kittyCards && s.kittyCards.length ? `<div class="kitty-seen">Kitty ${s.kittyCards.map((c) => `<img alt="${esc(c.label)}" src="${cardImageUrl(c)}">`).join('')}</div>` : ''}
      <p>Tap cards from your hand. Picked ${kittyPicks.size} of ${need}.</p>
      <div class="kitty-grid">${s.yourHand.map((c) => `<button type="button" data-kitty="${c.id}" class="${kittyPicks.has(c.id) ? 'picked' : ''}" aria-pressed="${kittyPicks.has(c.id)}" aria-label="${esc(c.label)}${kittyPicks.has(c.id) ? ', picked' : ''}"><img alt="" src="${cardImageUrl(c)}"></button>`).join('')}</div>
      <button class="primary" id="kitty-done" type="button" ${dealer || kittyPicks.size === need ? '' : 'disabled'}>${dealer && !kittyPicks.size ? 'Keep my hand' : 'Work the kitty'}</button>`;
    panel.hidden = false;
    panel.querySelectorAll('[data-kitty]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.kitty;
      if (kittyPicks.has(id)) kittyPicks.delete(id);
      else if (kittyPicks.size < need) kittyPicks.add(id);
      render(state, true);
    }));
    panel.querySelector('#kitty-done').addEventListener('click',
      () => post('/table/api/kitty', { cardIds: [...kittyPicks] }));
    return true;
  }
  return false;
}

/* Purpose: help and score sheet overlay, local to this solo match. */
function renderSheet(s) {
  const box = els.sheet;
  if (!sheetMode) { box.hidden = true; return; }
  if (sheetMode === 'help') {
    box.innerHTML = `<div class="kicker">How this table works</div><h2>Real Spades, your seat</h2>
      <p>Bertha is your partner. Follow suit if you can. Spades cannot lead until broken.
      2 and a Possible counts 2, pays plus 20 at 3 books, minus 20 under 2.</p>
      <p>${s.settings && s.settings.jjdd
        ? `Joker Joker Deuce Deuce is on at this table: ${jjddOrderText(s.settings.jjddDeuceHigh)} of Spades on down. Both deuces count as spades.`
        : 'Joker Joker Deuce Deuce can be set before the deal, and you pick which deuce rides higher. Tables play it both ways. Only the two deuces swap.'}</p>
      <p>A big hand sits in two rows so every card gets a thumb. Tap any card
      to lift it for a look. On your turn, legal cards rise with a gold edge
      and a marker. Tap a lifted legal card again, or Play card, to play it.
      Arrow keys walk the hand. House rules are set before the deal.
      A Boston is every book. Ten books on hand 1 wins the game.</p>
      <p>Solo Table Preview. You play the bots here. For real players, join a room and tap Table view.</p>`;
  } else {
    const rows = (s.history || []).map((h) => `<tr><td>${h.handNumber}</td>
      <td>${h.results[0].teamTricks} books · ${h.results[0].total > 0 ? '+' : ''}${h.results[0].total}</td>
      <td>${h.results[1].teamTricks} books · ${h.results[1].total > 0 ? '+' : ''}${h.results[1].total}</td>
      <td>${h.scores.join(' to ')}</td></tr>`).join('');
    box.innerHTML = `<div class="kicker">Score sheet</div><h2>${s.settings && s.settings.gameFormat === 'bestOf7'
      ? `Rounds ${(s.roundsWon || [0,0]).join(' to ')} · First to 4` : `First to ${s.targetScore}`}</h2>
      ${rows ? `<table><thead><tr><th>Hand</th><th>You + Bertha</th><th>June + Peaches</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table>`
        : '<p>No hands scored yet. The sheet fills as you play.</p>'}
      <button type="button" id="sheet-rules">Change rules and restart</button>`;
    const rules = box.querySelector('#sheet-rules');
    if (rules) rules.addEventListener('click', () => {
      if (!window.confirm('Restart this match and change the rules?')) return;
      sheetMode = null; settingsOpen = true; render(state, true);
    });
  }
  box.innerHTML += '<button type="button" id="sheet-close">Close</button>';
  box.hidden = false;
  box.querySelector('#sheet-close').addEventListener('click', () => { sheetMode = null; render(state, true); });
}

/* Purpose: show the one panel the moment needs: start, bid, score, or game over. */
function renderPanel(s) {
  const panel = els.panel;
  panel.className = '';
  if (s.phase === 'lobby' || settingsOpen) { settingsPanel(panel); return; }
  if (specialPanel(s, panel)) return;
  if (s.phase === 'bidding' && s.bidTurn === 0) {
    const numbers = Array.from({ length: s.yourHand.length || 13 }, (_, i) => i + 1)
      .map((n) => `<button type="button" data-bid="${n}">${n}</button>`).join('');
    panel.innerHTML = `<div class="kicker">Hand ${s.handNumber}</div><h2>What you got?</h2>
      <div class="bid-grid">${numbers}</div>
      <div class="bid-special">
        <button type="button" id="bid-nil">Nil</button>
        <button type="button" class="possible" id="bid-possible">2 and a Possible</button>
      </div>`;
    panel.hidden = false;
    panel.querySelectorAll('[data-bid]').forEach((button) => {
      /* Purpose: send a number bid in the shape the real engine parses. */
      button.addEventListener('click', () => { wakeSound(); playSound('bid'); post('/table/api/bid',
        { bidKind: 'num', bidValue: Number(button.dataset.bid) }); });
    });
    panel.querySelector('#bid-nil').addEventListener('click',
      () => { wakeSound(); playSound('bid'); post('/table/api/bid', { bidKind: 'nil' }); });
    panel.querySelector('#bid-possible').addEventListener('click',
      () => { wakeSound(); playSound('bid'); post('/table/api/bid', { bidKind: 'possible' }); });
    return;
  }
  if ((s.phase === 'handEnd' || s.phase === 'gameOver') && s.lastHand) {
    const boston = s.lastHand.bostonTeam !== null;
    const ten = s.gameOverReason === 'tenOnFirst';
    const title = ten ? '10 ON THE FIRST HAND' : boston ? 'BOSTON'
      : s.phase === 'gameOver' ? (s.winnerTeam === 0 ? 'You ran the table' : 'They ran the table')
        : `Hand ${s.handNumber} scored`;
    panel.className = boston || ten ? 'center celebration' : 'center';
    panel.innerHTML = `<div class="kicker">${s.phase === 'gameOver' ? 'Game over' : 'The math'}</div>
      <div class="${boston || ten ? 'big-word' : ''}"><h2>${esc(title)}</h2></div>
      <div class="score-rows">${scoreRow(s, 0)}${scoreRow(s, 1)}</div>
      <button class="primary" id="next" type="button">
        ${s.phase === 'gameOver' ? 'Run it back' : 'Next hand'}</button>
      ${s.phase === 'gameOver' ? '<button type="button" id="change-rules">Change rules</button>' : ''}`;
    panel.hidden = false;
    panel.querySelector('#next').addEventListener('click', () => {
      // Run it back is a fresh start, so it may ask for fullscreen again;
      // a plain next hand may not (the player's exit stands mid match).
      if (s.phase === 'gameOver') askFullscreen();
      post(s.phase === 'gameOver' ? '/table/api/start' : '/table/api/next-hand',
        s.phase === 'gameOver' ? { settings: s.settings } : {});
    });
    const change = panel.querySelector('#change-rules');
    if (change) change.addEventListener('click', () => { chosenSettings = { ...s.settings }; settingsOpen = true; render(state, true); });
    return;
  }
  panel.hidden = true;
  panel.innerHTML = '';
}

/* Purpose: show the last completed trick on request, cards and winner plain. */
function renderReview(s) {
  const box = els['trick-review'];
  els['last-trick'].hidden = !s.lastTrick;
  if (!reviewOpen || !s.lastTrick) { box.hidden = true; return; }
  const names = ['You', 'June Bug', 'Bertha', 'Peaches'];
  box.innerHTML = `<div class="review-title">Last trick · ${esc(names[s.lastTrick.winnerSeat])} took it`
    + `${s.lastTrick.cut ? ' · Cut' : ''}</div><div class="review-cards">`
    + s.lastTrick.plays.map((play) => `<figure class="${play.seat === s.lastTrick.winnerSeat ? 'won' : ''}">`
      + `<img alt="" src="${cardImageUrl(play.card)}"><figcaption>${esc(names[play.seat])}</figcaption></figure>`).join('')
    + `</div><button type="button" id="review-close">Close</button>`;
  box.hidden = false;
  box.querySelector('#review-close').addEventListener('click', () => { reviewOpen = false; render(state, true); });
}

/* Purpose: read state changes into sound, reactions, and table talk. No rules here:
 * suits and winners arrive from the engine, this only decides how the room feels. */
function feelEvents(prev, next) {
  if (!prev) return;
  const playsOf = (s) => (s.phase === 'trickPause' && s.lastTrick ? s.lastTrick.plays : s.trick);
  const before = new Set(playsOf(prev).map((p) => `${p.seat}:${p.card.id}`));
  const fresh = playsOf(next).filter((p) => !before.has(`${p.seat}:${p.card.id}`));
  const led = playsOf(next)[0];
  const isTrump = (c) => c.trump !== undefined ? c.trump : c.suit === 'S' || Boolean(c.joker);
  const cutPlay = led && !isTrump(led.card)
    ? fresh.find((p) => isTrump(p.card) && p.seat !== led.seat) : null;
  if (fresh.length && !cutPlay) playSound('card');
  if (cutPlay) {
    playSound('cut');
    moment(next.spadesBroken && !prev.spadesBroken ? 'CUT · SPADES BROKEN' : 'CUT');
    view.focus(cutPlay.seat, 1600);
    if (cutPlay.seat % 2 === 0) {
      view.react('cut', 1900);
      talk(cutPlay.seat === 2 ? 'Bertha: I had that one, baby.' : 'Bertha: There it is!');
    } else {
      if (cutPlay.seat === 3) view.react('peaches', 1900);
      talk(cutPlay.seat === 1 ? 'June Bug: Yall left that door open.' : 'Peaches: Cut. Next.');
    }
  } else if (next.spadesBroken && !prev.spadesBroken) {
    moment('SPADES BROKEN');
  }
  const newPause = next.phase === 'trickPause' && prev.phase !== 'trickPause' && next.lastTrick;
  if (newPause) {
    setTimeout(() => playSound('collect'), collectDelayMs(next.pace));
    view.focus(next.lastTrick.winnerSeat, 1400);
    if (!next.lastTrick.cut && next.lastTrick.winnerSeat === 2) talk('Bertha: That is how we do it.');
    if (!next.lastTrick.cut && next.lastTrick.winnerSeat === 0) talk('Bertha: Good card, partner.');
  }
  if ((next.phase === 'handEnd' || next.phase === 'gameOver') && next.lastHand) {
    const key = `${next.handNumber}:${next.scores.join(',')}:${next.phase}`;
    if (key === celebratedKey) return;
    celebratedKey = key;
    const hand = next.lastHand;
    if (hand.bostonTeam !== null || hand.tenOnFirstTeam !== null) {
      const us = (hand.bostonTeam ?? hand.tenOnFirstTeam) === 0;
      playSound('boston'); confetti();
      if (us) { view.react('boston', 5200); talk('Bertha: EVERY book. Tell it!', 3600); }
      else talk('June Bug: Yall saw it. Every book.', 3600);
    } else if (hand.results[0].set) {
      playSound('set'); talk('Bertha: Set happens. Deal the next one.');
    } else if (hand.results[1].set) {
      talk('Peaches: We got set? Run it back.');
    } else if (hand.results[0].bagPenalty || hand.results[1].bagPenalty) {
      moment('SANDBAGS', 1400);
    }
  }
}

/* Purpose: render a fresh state into the room, chrome, fan, and panel. */
function render(next, force = false) {
  const key = JSON.stringify(next) + `|${selectedId}`;
  if (!force && key === stateKey) return;
  const prev = state;
  state = next; stateKey = key;
  const plays = next.phase === 'trickPause' && next.lastTrick ? next.lastTrick.plays : next.trick;
  const paused = next.phase === 'trickPause' && next.lastTrick;
  view.setTrick(plays, paused ? next.lastTrick.winnerSeat : null,
    Boolean(paused && next.lastTrick.cut), next.pace);
  view.setActiveSeat(next.activeSeat);
  view.setHeldCounts(next.players);
  els.pace.textContent = `Pace: ${PACE_LABELS[next.pace] || 'Table'}`;
  els.pace.setAttribute('aria-label',
    `Pace ${PACE_LABELS[next.pace] || 'Table'}. Tap to change pace.`);
  // A settings panel owns the screen: no orphan You pill, fan, or stale
  // status line peeking out from behind it.
  document.body.classList.toggle('settings-open', next.phase === 'lobby' || settingsOpen);
  // Music follows the table the same way it follows a Classic room:
  // lobby instrumentals until a hand is running, full songs after.
  if (window.MusicPlayer) {
    window.MusicPlayer.setMode(MUSIC_GAME_PHASES.includes(next.phase) ? 'game' : 'lobby');
  }
  renderChrome(next);
  renderFan(next);
  renderPanel(next);
  document.body.classList.toggle('panel-open', !els.panel.hidden);
  // Modals own the lower screen. The Host hides whole for settings and
  // score panels, never a cap sliver behind the Boston math.
  view.setHostVisible(!(next.phase === 'lobby' || settingsOpen
    || next.phase === 'handEnd' || next.phase === 'gameOver'));
  renderReview(next);
  renderSheet(next);
  feelEvents(prev, next);
}

/* Purpose: poll the table server so bot moves land without a socket layer.
 * One poll at a time, never while the page is hidden, and no cached state:
 * a phone coming back from a call or a lock screen reads the table as it is. */
async function poll() {
  if (pollBusy || document.hidden) return;
  pollBusy = true;
  try {
    const response = await fetch('/table/api/state', { cache: 'no-store' });
    const data = await response.json();
    if (data.state) render(data.state);
  } catch { /* The next poll retries. A dead server should not spam toasts. */ }
  finally { pollBusy = false; }
}

/* Purpose: stop the poll clock. A hidden page earns nothing by asking. */
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

/* Purpose: start the poll clock and ask once right now, so returning to the
 * table never waits out a timer or shows the hand as it stood minutes ago. */
function startPolling() {
  stopPolling();
  poll();
  pollTimer = setInterval(poll, POLL_MS);
}

/* Purpose: play the lifted card from the clear action button. */
els['play-selected'].addEventListener('click', () => {
  if (!selectedId) return;
  const cardId = selectedId;
  selectedId = null;
  wakeSound(); playSound('card');
  throwCard(cardId, () => post('/table/api/play', { cardId }));
});

/* Purpose: leave the solo preview for the classic game at its stable
 * /classic address, where multiplayer rooms and records live. The solo
 * session keeps its cookie, so coming back to /table/ finds the same
 * table for a while. */
els.classic.addEventListener('click', () => { window.location.href = '/classic'; });

/* Purpose: the player owns sound. First tap also wakes WebAudio. */
els.sound.addEventListener('click', () => {
  wakeSound();
  soundMuted = setMuted(!soundMuted);
  els.sound.textContent = soundMuted ? 'Sound off' : 'Sound on';
  els.sound.setAttribute('aria-pressed', String(soundMuted));
  if (!soundMuted) playSound('bid');
});

// The shared sound choice (sound-prompt.js): one localStorage key both
// views read, plus a window event when a first-time player answers the
// popup. The effects take the same answer the music does, so one Yes
// or No settles the whole table. The Sound button above stays the
// player's own switch after that.
const SOUND_CHOICE_KEY = 'tap_sound_choice';
const SOUND_GATE_PHASES = ['blind', 'bidding', 'kitty', 'playing', 'trickPause'];

/* Purpose: read the stored sound choice without ever throwing, the
 * same guard the music player uses. Returns 'on', 'off', or null. */
function storedSoundChoice() {
  try {
    const value = window.localStorage.getItem(SOUND_CHOICE_KEY);
    return value === 'on' || value === 'off' ? value : null;
  } catch { return null; }
}

/* Purpose: put the effects on the side of the choice the player made,
 * and make the Sound button tell the same story. */
function applyFxChoice(on) {
  soundMuted = setMuted(!on);
  els.sound.textContent = soundMuted ? 'Sound off' : 'Sound on';
  els.sound.setAttribute('aria-pressed', String(soundMuted));
  if (on) wakeSound();
}

// A stored No from either view mutes the effects from the first frame.
if (storedSoundChoice() === 'off') applyFxChoice(false);
// A fresh answer in the popup lands here the moment it is tapped.
window.addEventListener('tap-sound-choice', (event) => {
  applyFxChoice(!!(event.detail && event.detail.on));
});
// The popup holds its question while a hand is live on this table.
window.TapSoundGate = () => !!(state && SOUND_GATE_PHASES.includes(state.phase));

/* Purpose: cycle relaxed, table, and fast pacing on the server. */
els.pace.addEventListener('click', () => {
  wakeSound();
  const current = state && state.pace ? state.pace : 'table';
  const next = PACES[(PACES.indexOf(current) + 1) % PACES.length];
  post('/table/api/pace', { pace: next });
});

/* Full screen: the button toggles it, and the Deal me in tap asks once.
 * The API only answers real taps, which both of those are. Where the API
 * does not exist the button hides and the layout stands on its own:
 * fullscreen buys back the browser chrome's height on Android Chrome,
 * but it is a bonus, never a dependency. iPhone Safari offers no element
 * fullscreen at all; iPad Safari uses the webkit names. Leaving is the
 * player's word: nothing re-asks until a fresh start or the button. */
// The document element, not the table: the shared music bar is a child
// of body, and fullscreening the table alone would hide the very bar
// the fan makes room for. The whole page is the game on this route.
const fsRoot = document.documentElement;
const fsRequest = fsRoot.requestFullscreen || fsRoot.webkitRequestFullscreen;
const fsExit = document.exitFullscreen || document.webkitExitFullscreen;
/* Purpose: the element currently filling the screen, either spelling. */
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;

/* Purpose: one fullscreen request from a real tap, refusal swallowed.
 * A browser that says no leaves the game exactly as it was. The button
 * repaints when the request settles, not only on fullscreenchange:
 * some browsers deliver that event late, and the words must not lag
 * the state they name. */
function askFullscreen() {
  if (!fsRequest || fsElement()) return;
  const plain = () => {
    try {
      const asked = fsRequest.call(fsRoot);
      if (asked && asked.catch) asked.catch(() => {});
      if (asked && asked.then) asked.then(paintFullscreenButton);
    } catch { /* refused is an answer */ }
  };
  try {
    const asked = fsRequest.call(fsRoot, { navigationUI: 'hide' });
    if (asked && asked.catch) asked.catch(plain);
    if (asked && asked.then) asked.then(paintFullscreenButton);
  } catch { plain(); }
}

/* Purpose: keep the button's words and pressed state honest. */
function paintFullscreenButton() {
  const active = Boolean(fsElement());
  els.fullscreen.textContent = active ? 'Exit full' : 'Full screen';
  els.fullscreen.setAttribute('aria-pressed', String(active));
}

if (!fsRequest) els.fullscreen.hidden = true;
else {
  els.fullscreen.addEventListener('click', () => {
    wakeSound();
    if (fsElement()) {
      if (!fsExit) return;
      try {
        const left = fsExit.call(document);
        if (left && left.then) left.then(paintFullscreenButton);
        else paintFullscreenButton();
      } catch { paintFullscreenButton(); }
    } else askFullscreen();
  });
  // Entering or leaving changes the glass the scene must fit, so refit.
  document.addEventListener('fullscreenchange', () => { paintFullscreenButton(); view.resize(); });
  document.addEventListener('webkitfullscreenchange', () => { paintFullscreenButton(); view.resize(); });
  paintFullscreenButton();
}

/* Purpose: open or close the last trick review. */
els['last-trick'].addEventListener('click', () => {
  reviewOpen = !reviewOpen;
  if (state) render(state, true);
});

/* Purpose: any first interaction may wake sound, never before it. */
window.addEventListener('pointerdown', wakeSound, { once: true });

/* Purpose: keep the fan fitted when the phone turns. */
window.addEventListener('resize', () => { if (state) render(state, true); });

startPolling();

/* Purpose: background and return. Hide pauses polling, showing the page,
 * regaining the network, or a back forward restore all poll at once. The
 * server holds the session, so a refresh lands on the same hand too. */
document.addEventListener('visibilitychange',
  () => (document.hidden ? stopPolling() : startPolling()));
window.addEventListener('online', startPolling);
window.addEventListener('pageshow', startPolling);
window.addEventListener('pagehide', stopPolling);

/*
 * Purpose: a lost 3D room steps aside for plain felt and the game goes on.
 * Interface for the scene: dispatch window events table-webgl-lost and
 * table-webgl-restored, or let the canvas context events below do it. On a
 * restore the current state renders again so the room repaints the trick.
 */
window.addEventListener('table-webgl-lost', () => showSceneFallback(true));
window.addEventListener('table-webgl-restored', () => {
  showSceneFallback(false);
  if (state) render(state, true);
});
els.scene.addEventListener('webglcontextlost', (event) => {
  event.preventDefault(); // asking the browser to allow a later restore
  showSceneFallback(true);
});
els.scene.addEventListener('webglcontextrestored', () => {
  showSceneFallback(false);
  if (state) render(state, true);
});

/* Purpose: help and score sheet are one tap away, never in the trick's way for long. */
els.help.addEventListener('click', () => { sheetMode = sheetMode === 'help' ? null : 'help'; if (state) render(state, true); });
els.scores.addEventListener('click', () => { sheetMode = sheetMode === 'scores' ? null : 'scores'; if (state) render(state, true); });
