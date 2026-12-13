/*
 * table-game.js: one solo table session, driven by the real 2 and a Possible engine.
 *
 * Parts: seeded random numbers, House Rules settings, session setup, dealing,
 * blind bids, both kitty modes, bidding, card play, bot steps, trick scoring,
 * hand scoring with history, and the public state the browser sees.
 * How to test: node test/table-integration-test.js from the app root.
 *
 * Module purpose: hold the turn flow for one human and three bots without
 * copying any Spades rule. Deck, legal cards, trick winner, bids, scoring,
 * Boston, and 10 on the first hand all come from ../game.js. Bot judgment
 * comes from ../bots.js. Only the solo flow is here, because server.js owns
 * multiplayer rooms, sockets, chat, and records this preview must not touch. The flow below mirrors that production server hand for hand: the
 * self bid kitty, the blind window, the dealer trade, the high bidder kitty,
 * and hand scoring read the same way here as they do live.
 * Flow: lobby, then per hand some of blind, kitty, and bidding in the
 * production order, then playing, trickPause, then handEnd or gameOver.
 * Invariants: seat 0 is the Host, seat 1 Uncle June Bug on the left, seat 2
 * Auntie Bertha across as partner, seat 3 Cousin Peaches on the right. That is
 * the production mapping: seats 0 and 2 against seats 1 and 3, and the seat
 * after you sits on your left. Bot hands never leave this module, and neither
 * does a kitty the human has no right to see. Renege Call Outs stay off here
 * on purpose: the bots always choose legal cards and the solo table has no
 * accusation route, so it could not judge a call out honestly.
 * Test location: test/table-integration-test.js.
 */
'use strict';

const crypto = require('node:crypto');
const G = require('../game.js');
const BOTS = require('../bots.js');

const HUMAN_SEAT = 0;
// Pace names the browser may choose. The server owns the actual delays.
const PACES = Object.freeze(['relaxed', 'table', 'fast']);
const SEAT_COUNT = 4;
const PLAYER_NAMES = ['You', 'Uncle June Bug', 'Auntie Bertha', 'Cousin Peaches'];
// Production seats bots in join order with these personalities, so the solo
// table keeps the same temperaments: June Bug steady, Bertha bold, Peaches quiet.
const BOT_PERSONALITIES = [null, 'steady', 'bold', 'quiet'];
// The choices production accepts for each House Rule. Anything else a client
// sends falls back to the default, the same allow list the live host panel uses.
const TARGET_SCORES = Object.freeze([250, 350, 500, 750]);
const GAME_FORMATS = Object.freeze(['points', 'bestOf7']);
const KITTY_MODES = Object.freeze(['off', 'highbidder', 'dealer']);
// Blind Bids, as production runs them: a team trailing by 100 or more at the
// start of a hand may call a blind team bid of 6 to 10 books, sight unseen.
const BLIND_TRAIL_POINTS = 100;
const BLIND_MIN_BOOKS = 6;
const BLIND_MAX_BOOKS = 10;
// Sandbags roll over every 10, so the stored bag count is always under 10.
const BAGS_PER_PENALTY = 10;
// The production default table: 500 points, every House Rule off.
const SETTINGS = Object.freeze({
  targetScore: 500, gameFormat: 'points', jjdd: false, jjddDeuceHigh: 'spade',
  kitty: 'off',
  firstHandBidsItself: false, blindBids: false, renegeCallOuts: false,
  format: 'partners',
});

/*
 * Purpose: clean a settings object from the browser against the production
 * allow lists. Valid fields are kept, anything else keeps its default, and
 * unknown fields are dropped. A legacy boolean kitty maps the production
 * way: true meant the high bidder kitty, false meant off. Renege Call Outs
 * are forced off no matter what arrives, for the reason in the file header.
 */
function sanitizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const out = { ...SETTINGS };
  if (TARGET_SCORES.includes(s.targetScore)) out.targetScore = s.targetScore;
  if (GAME_FORMATS.includes(s.gameFormat)) out.gameFormat = s.gameFormat;
  if (typeof s.jjdd === 'boolean') out.jjdd = s.jjdd;
  // Only the two named deuce orders land. A bad value, or a missing key from
  // an older client, keeps the original spade high default.
  if (G.JJDD_DEUCE_HIGHS.includes(s.jjddDeuceHigh)) out.jjddDeuceHigh = s.jjddDeuceHigh;
  if (KITTY_MODES.includes(s.kitty)) out.kitty = s.kitty;
  else if (typeof s.kitty === 'boolean') out.kitty = s.kitty ? 'highbidder' : 'off';
  if (typeof s.firstHandBidsItself === 'boolean') out.firstHandBidsItself = s.firstHandBidsItself;
  if (typeof s.blindBids === 'boolean') out.blindBids = s.blindBids;
  out.renegeCallOuts = false;
  out.format = 'partners';
  return out;
}

/* Purpose: one unpredictable number from 0 up to 1 for a real deal. The
 * classic server shuffles with crypto too, so the solo table never deals a
 * hand a visitor could predict from Math.random state. */
function cryptoRandom() {
  return crypto.randomInt(4294967296) / 4294967296;
}

/* Purpose: make a repeatable random source from a seed, for tests and screenshots. */
function seededRng(seed) {
  let state = (seed >>> 0) || 1;
  // Mulberry32: tiny, fast, and good enough for shuffling a deck.
  return function nextRandom() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Purpose: shuffle a copy of a list so the engine deck is never mutated. */
function shuffled(list, rng) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/* Purpose: name the team a seat plays on. Partners sit two seats apart. */
function teamOf(seat) { return seat % 2; }

/*
 * Purpose: say whether the First Hand Bids Itself rule is running right now:
 * the setting is on and the current, or just scored, hand is hand 1.
 */
function isSelfBidHand(session) {
  return Boolean(session.settings.firstHandBidsItself && session.handNumber === 1);
}

/* Purpose: create a fresh solo session in the lobby. Seed and settings are optional. */
function createSession(options = {}) {
  const rng = options.seed === undefined ? cryptoRandom : seededRng(options.seed);
  return {
    rng, settings: sanitizeSettings(options.settings),
    phase: 'lobby', handNumber: 0, dealerIdx: 0,
    scores: [0, 0], bags: [0, 0], roundsWon: [0, 0], history: [],
    hands: [[], [], [], []], bids: [null, null, null, null],
    books: [0, 0, 0, 0], trick: [], lastTrick: null, spadesBroken: false,
    // Completed tricks this hand, seat and card only. Every card here was
    // played in the open, so the bots may count them like a person would.
    playedTricks: [],
    blindEligible: [false, false], teamBlind: [null, null],
    blindDecisions: ['none', 'none', 'none', 'none'],
    kitty: [], kittyCards: [], kittyWinnerIdx: null, kittyAfterBlind: false,
    bidTurn: null, currentTurn: null, leaderIdx: null, lastHand: null,
    winnerTeam: null, gameOverReason: null, scoreSnapshot: null, pace: 'table',
    notice: 'Take your seat. Bertha has your back.',
  };
}

/* Purpose: open bidding with the first seat left of the dealer still owing a bid. */
function openBidding(session) {
  session.phase = 'bidding';
  let next = (session.dealerIdx + 1) % SEAT_COUNT;
  while (session.bids[next]) next = (next + 1) % SEAT_COUNT;
  session.bidTurn = next;
  session.notice = next === HUMAN_SEAT
    ? 'Your bid.' : `${PLAYER_NAMES[next]} to bid.`;
}

/* Purpose: move into play, leader left of dealer, kitty buried for good. */
function beginPlay(session) {
  session.kitty = [];
  session.kittyCards = [];
  session.phase = 'playing';
  session.bidTurn = null;
  session.leaderIdx = (session.dealerIdx + 1) % SEAT_COUNT;
  session.currentTurn = session.leaderIdx;
  session.notice = isSelfBidHand(session)
    ? `First hand bids itself. ${PLAYER_NAMES[session.currentTurn]} leads.`
    : `${PLAYER_NAMES[session.currentTurn]} leads.`;
}

/*
 * Purpose: open the dealer kitty trade. The kitty cards stay out of the
 * dealer's hand; the dealer alone sees them, and only when that dealer is
 * the human do they appear in the public state.
 */
function beginDealerKitty(session) {
  session.kittyWinnerIdx = session.dealerIdx;
  session.phase = 'kitty';
  session.bidTurn = null;
  session.currentTurn = null;
  session.notice = session.dealerIdx === HUMAN_SEAT
    ? 'You dealt. Work the kitty before bidding.'
    : `${PLAYER_NAMES[session.dealerIdx]} works the dealer kitty.`;
}

/*
 * Purpose: carry on after the dealer trade, the production way. A self bid
 * hand goes straight to play, a hand whose bids are all in already also goes
 * straight to play, and anything else opens bidding at the first owing seat.
 */
function proceedAfterDealerKitty(session) {
  session.kittyCards = [];
  if (isSelfBidHand(session)) { beginPlay(session); return; }
  if (session.bids.every(Boolean)) { beginPlay(session); return; }
  openBidding(session);
}

/*
 * Purpose: close the blind window once every seat that owed a call has made
 * one, declared, looked, or been covered. Returns true when it closed. The
 * dealer trade that waited for the window runs now, unless the dealer's own
 * team declared blind: then the dealer must not see the kitty, the trade is
 * skipped, and the kitty stays buried unseen.
 */
function checkBlindDone(session) {
  if (session.phase !== 'blind') return false;
  if (session.blindDecisions.some((d) => d === 'pending')) return false;
  if (session.kittyAfterBlind) {
    session.kittyAfterBlind = false;
    if (!session.teamBlind[teamOf(session.dealerIdx)]) { beginDealerKitty(session); return true; }
  }
  if (session.bids.every(Boolean)) { finishBidding(session); return true; }
  openBidding(session);
  return true;
}

/*
 * Purpose: finish a full set of bids. In high bidder mode the highest
 * individual bidder takes the kitty into their hand and owes the put back;
 * the dealer's kitty never reaches this branch, its trade ran before bidding.
 * The tie code is copied exactly from production: order is measured from the
 * bid turn standing at this moment, which is the last bidder after a normal
 * round, or null, read as seat 0, when a blind window covered everybody.
 * That is what the live table does, so the solo table does it too, even
 * though the production comment calls it the earliest bidder.
 */
function finishBidding(session) {
  if (G.kittyMode(session.settings) === 'highbidder') {
    let bestSeat = 0; let bestVal = -1; let bestOrder = 99;
    session.bids.forEach((bid, i) => {
      const v = G.bidValue(bid);
      const order = (i - session.bidTurn + SEAT_COUNT) % SEAT_COUNT;
      if (v > bestVal || (v === bestVal && order < bestOrder)) {
        bestVal = v; bestSeat = i; bestOrder = order;
      }
    });
    session.kittyWinnerIdx = bestSeat;
    session.hands[bestSeat] = session.hands[bestSeat].concat(session.kitty);
    session.phase = 'kitty';
    session.bidTurn = null;
    session.currentTurn = null;
    session.notice = bestSeat === HUMAN_SEAT
      ? 'High bid takes the kitty. Put 4 cards back.'
      : `${PLAYER_NAMES[bestSeat]} takes the kitty.`;
    return;
  }
  beginPlay(session);
}

/*
 * Purpose: deal one hand exactly the production way, then branch the way the
 * live server branches: a self bid hand has no bidding and no blind window,
 * and its kitty belongs to the dealer because there is no high bidder; a
 * blind window opens before any eligible seat sees cards, with the dealer
 * trade held until it closes; otherwise the dealer trade or bidding opens.
 */
function startHand(session) {
  session.handNumber += 1;
  if (session.handNumber > 1) session.dealerIdx = (session.dealerIdx + 1) % SEAT_COUNT;
  const s = session.settings;
  const deck = shuffled(G.buildDeck(s), session.rng);
  const handSize = G.handSizeFor(s);
  session.hands = [0, 1, 2, 3].map((i) => deck.slice(i * handSize, (i + 1) * handSize));
  session.bids = [null, null, null, null];
  session.books = [0, 0, 0, 0];
  session.trick = []; session.lastTrick = null; session.spadesBroken = false;
  session.playedTricks = [];
  session.blindDecisions = ['none', 'none', 'none', 'none'];
  session.teamBlind = [null, null];
  session.blindEligible = [false, false];
  const kMode = G.kittyMode(s);
  // The kitty is whatever the deal left over: 4 cards off 12 card hands, or
  // the 2 cards left from the full 54 card deck in dealer mode.
  session.kitty = kMode === 'off'
    ? [] : deck.slice(SEAT_COUNT * handSize, SEAT_COUNT * handSize + G.kittySizeFor(s));
  session.kittyCards = session.kitty.slice();
  session.kittyAfterBlind = false;
  session.kittyWinnerIdx = null;
  session.lastHand = null; session.winnerTeam = null; session.gameOverReason = null;
  session.scoreSnapshot = {
    scores: session.scores.slice(), bags: session.bags.slice(),
    roundsWon: session.roundsWon.slice(),
  };
  session.bidTurn = null; session.currentTurn = null; session.leaderIdx = null;
  session.notice = `Hand ${session.handNumber}. ${PLAYER_NAMES[session.dealerIdx]} dealt.`;
  if (isSelfBidHand(session)) {
    // No bidding round at all on hand 1: no Nil, no signature bid, and no
    // blind call either, because there is nothing to bid. With a kitty on,
    // the dealer does the exchange, the 4 card put back in high bidder mode
    // or the up to 2 card trade in dealer mode.
    if (kMode === 'highbidder') {
      session.kittyWinnerIdx = session.dealerIdx;
      session.hands[session.dealerIdx] = session.hands[session.dealerIdx].concat(session.kitty);
      session.phase = 'kitty';
      session.notice = session.dealerIdx === HUMAN_SEAT
        ? 'First hand bids itself. You dealt, so put 4 kitty cards back.'
        : `First hand bids itself. ${PLAYER_NAMES[session.dealerIdx]} works the kitty.`;
      return session;
    }
    if (kMode === 'dealer') { beginDealerKitty(session); return session; }
    beginPlay(session);
    return session;
  }
  if (s.blindBids) {
    for (let t = 0; t < 2; t++) {
      if (session.scores[t] + BLIND_TRAIL_POINTS <= session.scores[1 - t]) {
        session.blindEligible[t] = true;
      }
    }
    if (session.blindEligible[0] || session.blindEligible[1]) {
      session.blindDecisions = session.blindDecisions
        .map((d, i) => (session.blindEligible[teamOf(i)] ? 'pending' : d));
      session.phase = 'blind';
      // The dealer trade needs the dealer to see cards, and nobody eligible
      // sees cards before their blind call, so the trade waits.
      session.kittyAfterBlind = kMode === 'dealer';
      session.notice = session.blindDecisions[HUMAN_SEAT] === 'pending'
        ? 'Down 100 or more. Call it blind, or look at your cards.'
        : 'A blind call is on the table.';
      return session;
    }
  }
  if (kMode === 'dealer') { beginDealerKitty(session); return session; }
  session.phase = 'bidding';
  session.bidTurn = (session.dealerIdx + 1) % SEAT_COUNT;
  return session;
}

/*
 * Purpose: start a brand new game from the lobby or after game over. Settings
 * may ride along, sanitized the same way a fresh session reads them, and the
 * scored hand history resets with the scores.
 */
function startGame(session, settings) {
  if (settings !== undefined) session.settings = sanitizeSettings(settings);
  session.scores = [0, 0]; session.bags = [0, 0]; session.roundsWon = [0, 0];
  session.history = []; session.lastHand = null;
  session.winnerTeam = null; session.gameOverReason = null;
  session.handNumber = 0; session.dealerIdx = 0;
  return startHand(session);
}

/*
 * Purpose: take one seat's blind call. Body is { action: 'look' } to see the
 * cards and bid normally, or { value: 6 to 10 } to declare. A declaration is
 * the team's whole bid: the declarer is the bidder of record and the partner
 * is covered, placing no bid of their own, even if the partner already
 * looked. Error string or null, in the production order of checks.
 */
function applyBlind(session, seat, body) {
  const msg = body && typeof body === 'object' ? body : {};
  if (msg.action === 'look') {
    if (session.phase !== 'blind') return 'There is no blind call to make right now.';
    if (session.blindDecisions[seat] !== 'pending') {
      return 'You already made your blind call for this hand.';
    }
    session.blindDecisions[seat] = 'look';
    session.notice = `${PLAYER_NAMES[seat]} looked.`;
    checkBlindDone(session);
    return null;
  }
  if (session.phase !== 'blind') {
    return 'Blind bids are only called before anyone looks at their cards.';
  }
  if (session.blindDecisions[seat] === 'look') {
    return 'You already looked at your cards. Blind is off the table for you this hand.';
  }
  if (session.blindDecisions[seat] !== 'pending') return 'Blind is not open to you on this hand.';
  const team = teamOf(seat);
  if (session.teamBlind[team]) return 'Your team already has a blind bid this hand.';
  const v = msg.value | 0;
  if (v < BLIND_MIN_BOOKS || v > BLIND_MAX_BOOKS) {
    return `Blind bids run from ${BLIND_MIN_BOOKS} to ${BLIND_MAX_BOOKS} books.`;
  }
  session.teamBlind[team] = { value: v, declarerSeat: seat };
  session.bids[seat] = { kind: 'blind', value: v };
  session.blindDecisions[seat] = 'blind';
  const mateSeat = (seat + 2) % SEAT_COUNT;
  session.bids[mateSeat] = { kind: 'blindCovered' };
  if (session.blindDecisions[mateSeat] === 'pending') {
    session.blindDecisions[mateSeat] = 'covered';
  }
  session.notice = `${PLAYER_NAMES[seat]} called Blind ${v}.`;
  checkBlindDone(session);
  return null;
}

/* Purpose: accept the human blind call, { action: 'look' } or { value }. */
function humanBlind(session, body) {
  return applyBlind(session, HUMAN_SEAT, body);
}

/*
 * Purpose: take the high bidder put back: exactly the kitty size in distinct
 * cards from the winner's hand, then play opens. Error string or null.
 */
function applyKittyDiscard(session, seat, cardIds) {
  if (session.phase !== 'kitty') return 'No kitty exchange right now.';
  if (G.kittyMode(session.settings) === 'dealer') {
    return 'This table runs the dealer kitty trade. There is no 4 card put back here.';
  }
  if (session.kittyWinnerIdx !== seat) return 'The kitty is not yours to work on this hand.';
  const need = G.kittySizeFor(session.settings);
  const ids = Array.isArray(cardIds) ? cardIds : [];
  if (ids.length !== need || new Set(ids).size !== need) {
    return `Pick exactly ${need} cards to put back.`;
  }
  const picked = ids.map((id) => session.hands[seat].find((c) => c.id === id));
  if (picked.some((c) => !c)) return 'One of those cards is not in your hand.';
  session.hands[seat] = session.hands[seat].filter((c) => !ids.includes(c.id));
  session.kitty = [];
  beginPlay(session);
  return null;
}

/*
 * Purpose: take the dealer kitty trade: 0, 1, or 2 distinct hand cards given
 * up for kitty cards. Production takes the first cards off the kitty in
 * dealt order, not cards the dealer names, so the solo table does the same;
 * the given up cards become the buried kitty. Error string or null.
 */
function applyKittySwap(session, seat, cardIds) {
  if (session.phase !== 'kitty') return 'No kitty exchange right now.';
  if (G.kittyMode(session.settings) !== 'dealer') {
    return 'Only a dealer kitty table trades cards with the kitty.';
  }
  if (session.kittyWinnerIdx !== seat || seat !== session.dealerIdx) {
    return 'The dealer works this kitty.';
  }
  const ids = Array.isArray(cardIds) ? cardIds : [];
  if (ids.length > session.kitty.length || new Set(ids).size !== ids.length) {
    return `Trade 0, 1, or ${session.kitty.length} cards from your hand.`;
  }
  const picked = ids.map((id) => session.hands[seat].find((c) => c.id === id));
  if (picked.some((c) => !c)) return 'One of those cards is not in your hand.';
  const taken = session.kitty.slice(0, ids.length);
  session.kitty = picked.concat(session.kitty.slice(ids.length));
  session.hands[seat] = session.hands[seat].filter((c) => !ids.includes(c.id)).concat(taken);
  proceedAfterDealerKitty(session);
  return null;
}

/* Purpose: route a kitty action to the trade or the put back by table mode. */
function applyKitty(session, seat, cardIds) {
  return G.kittyMode(session.settings) === 'dealer'
    ? applyKittySwap(session, seat, cardIds)
    : applyKittyDiscard(session, seat, cardIds);
}

/* Purpose: accept the human kitty cards, swap or discard as the mode says. */
function humanKitty(session, cardIds) {
  return applyKitty(session, HUMAN_SEAT, cardIds);
}

/* Purpose: record one seat's bid after engine parsing. Returns an error string or null. */
function applyBid(session, seat, bid) {
  if (session.phase !== 'bidding') return 'Bidding is not open right now.';
  if (session.bidTurn !== seat) return 'Not your bid yet.';
  if (session.bids[seat]) return 'You already bid this hand.';
  if (!bid) return 'Bid 1 to 13, Nil, or 2 and a Possible.';
  if (bid.kind === 'num' && bid.value > session.hands[seat].length) {
    return 'You cannot bid more books than you hold cards.';
  }
  session.bids[seat] = bid;
  session.notice = `${PLAYER_NAMES[seat]} bid ${G.bidLabel(bid)}.`;
  // bidTurn still names this last bidder here, which is exactly what the
  // production high bidder tie code reads. Do not clear it before the call.
  if (session.bids.every(Boolean)) { finishBidding(session); return null; }
  let next = seat;
  do { next = (next + 1) % SEAT_COUNT; } while (session.bids[next]);
  session.bidTurn = next;
  return null;
}

/* Purpose: accept the human bid in the same message shape production parses. */
function humanBid(session, message) {
  return applyBid(session, HUMAN_SEAT, G.parseBid(message));
}

/* Purpose: list the card ids a seat may legally play right now, per the engine. */
function legalIds(session, seat) {
  if (session.phase !== 'playing' || session.currentTurn !== seat) return [];
  return G.legalCards(session.hands[seat], session.trick, session.settings, session.spadesBroken)
    .map((card) => card.id);
}

/* Purpose: finish a four card trick: winner, books, spades broken, and the pause. */
function completeTrick(session) {
  const winIdx = G.trickWinner(session.trick, session.settings);
  const winSeat = session.trick[winIdx].playerIdx;
  session.books[winSeat] += 1;
  const ledSuit = G.effectiveSuit(session.trick[0].card, session.settings);
  // Same reading as production: a trump over a plain lead breaks spades, and
  // a spade led trick means spades are plainly out in the open.
  if (session.trick.some((t) => G.isTrump(t.card, session.settings))) session.spadesBroken = true;
  const cut = G.isCutTrick(session.trick, session.settings);
  session.lastTrick = {
    plays: session.trick.map((t) => ({ seat: t.playerIdx, card: t.card })),
    winnerSeat: winSeat, cut, ledSuit,
  };
  session.playedTricks.push({
    plays: session.trick.map((t) => ({ playerIdx: t.playerIdx, card: t.card })),
  });
  session.trick = [];
  session.leaderIdx = winSeat;
  session.currentTurn = null;
  session.phase = 'trickPause';
  session.notice = cut
    ? `${PLAYER_NAMES[winSeat]} cut it.`
    : `${PLAYER_NAMES[winSeat]} takes the book.`;
}

/* Purpose: play one card for a seat if the engine calls it legal. Error string or null. */
function applyPlay(session, seat, cardId) {
  if (session.phase !== 'playing') return 'No card can be played right now.';
  if (session.currentTurn !== seat) return 'Not your turn yet.';
  const card = session.hands[seat].find((c) => c.id === cardId);
  if (!card) return 'That card is not in your hand.';
  if (!legalIds(session, seat).includes(card.id)) {
    return session.trick.length
      ? 'You have to follow suit if you can.'
      : 'Spades are not broken yet. You cannot lead them.';
  }
  session.hands[seat] = session.hands[seat].filter((c) => c.id !== card.id);
  if (session.trick.length === 0 && G.isTrump(card, session.settings)) session.spadesBroken = true;
  session.trick.push({ playerIdx: seat, card });
  // Last trick stays until the next one completes, so players can review it.
  if (session.trick.length === SEAT_COUNT) { completeTrick(session); return null; }
  session.currentTurn = (seat + 1) % SEAT_COUNT;
  session.notice = session.currentTurn === HUMAN_SEAT
    ? 'Your turn.' : `${PLAYER_NAMES[session.currentTurn]} to play.`;
  return null;
}

/*
 * Purpose: score the finished hand with the engine from the hand start
 * snapshot, the production way. A self bid hand scores what it took, a blind
 * bid rides the normal engine scoring so made blind books pay double and a
 * set stays single, and Best of 7 rounds, Boston, 10 on the first hand, and
 * the points target all come from evaluateHandEnd. The scored hand is filed
 * in history as well as lastHand, so the score sheet can show every hand.
 */
function scoreHand(session) {
  const snap = session.scoreSnapshot
    || { scores: [0, 0], bags: [0, 0], roundsWon: [0, 0] };
  const selfBid = isSelfBidHand(session);
  const results = [];
  const newScores = [0, 0]; const newBags = [0, 0];
  for (let team = 0; team < 2; team++) {
    const seats = [team, team + 2];
    const result = selfBid
      ? G.scoreSelfBidTeam(seats.map((s) => session.books[s]), snap.bags[team])
      : G.scoreTeam(
        seats.map((s) => session.bids[s]), seats.map((s) => session.books[s]), snap.bags[team]);
    newScores[team] = snap.scores[team] + result.total;
    newBags[team] = result.bagsAfter % BAGS_PER_PENALTY;
    results.push({ team, seats, ...result, scoreAfter: newScores[team] });
  }
  session.scores = newScores; session.bags = newBags;
  const outcome = G.evaluateHandEnd({
    handNumber: session.handNumber,
    teamBooks: results.map((r) => r.teamTricks),
    totalBooks: G.handSizeFor(session.settings),
    handTotals: results.map((r) => r.total),
    handSets: results.map((r) => Boolean(r.set)),
    scores: session.scores.slice(), targetScore: session.settings.targetScore,
    gameFormat: session.settings.gameFormat, roundsWon: snap.roundsWon,
  });
  session.roundsWon = outcome.roundsWonAfter;
  session.winnerTeam = outcome.winnerTeam;
  session.gameOverReason = outcome.gameOverReason;
  const entry = {
    handNumber: session.handNumber,
    selfBid,
    bids: selfBid
      ? PLAYER_NAMES.map(() => 'Bids itself')
      : session.bids.map((b) => G.bidLabel(b)),
    books: session.books.slice(),
    // Production names the same per seat counts tricks in its last hand, so
    // both names ride along and no reader has to guess.
    tricks: session.books.slice(),
    results,
    totals: results.map((r) => r.total),
    scores: session.scores.slice(),
    bags: session.bags.slice(),
    bostonTeam: outcome.bostonTeam,
    tenOnFirstTeam: outcome.tenOnFirstTeam,
    roundWinner: outcome.roundWinner,
    roundsWon: session.roundsWon.slice(),
    winnerTeam: outcome.winnerTeam,
    gameOverReason: outcome.gameOverReason,
  };
  session.lastHand = entry;
  session.history.push(entry);
  session.phase = outcome.winnerTeam === null ? 'handEnd' : 'gameOver';
  session.currentTurn = null;
  session.notice = session.phase === 'gameOver' ? 'That is the game.' : 'Hand scored.';
}

/* Purpose: leave the trick pause, either to the next lead or to hand scoring. */
function advanceAfterTrick(session) {
  if (session.phase !== 'trickPause') return false;
  if (session.hands.every((hand) => hand.length === 0)) { scoreHand(session); return true; }
  session.phase = 'playing';
  session.currentTurn = session.leaderIdx;
  session.notice = session.currentTurn === HUMAN_SEAT
    ? 'Your lead.' : `${PLAYER_NAMES[session.currentTurn]} leads.`;
  return true;
}

/*
 * Purpose: say whose move the table is waiting on, or null when nobody moves.
 * The blind window is the one solo pacing choice: a pending human is asked
 * first, so no bot declares or looks out from under the blind prompt, then
 * the first pending bot. Who may call, and what a call does, stays production.
 */
function activeSeat(session) {
  if (session.phase === 'blind') {
    if (session.blindDecisions[HUMAN_SEAT] === 'pending') return HUMAN_SEAT;
    const seat = session.blindDecisions.findIndex((d) => d === 'pending');
    return seat === -1 ? null : seat;
  }
  if (session.phase === 'kitty') return session.kittyWinnerIdx;
  if (session.phase === 'bidding') return session.bidTurn;
  if (session.phase === 'playing') return session.currentTurn;
  return null;
}

/*
 * Purpose: the public table a solo bot may judge from, and nothing more.
 * Bids, books, scores, bags, and completed tricks are what the human already
 * saw. Hidden hands and the kitty are not here at all.
 */
function publicBotContext(session, seat) {
  return {
    seat,
    bids: session.bids.map((b) => (b ? { ...b } : null)),
    books: session.books.slice(),
    scores: session.scores.slice(),
    bags: session.bags.slice(),
    playedTricks: session.playedTricks.map((t) => ({
      plays: t.plays.map((play) => ({ playerIdx: play.playerIdx, card: play.card })),
    })),
    handNumber: session.handNumber,
    selfBidHand: isSelfBidHand(session),
  };
}

/*
 * Purpose: let the waiting bot make its one move, blind call, kitty work,
 * bid, or card, using the same production bot judgment for each.
 */
function stepBot(session) {
  const seat = activeSeat(session);
  if (seat === null || seat === HUMAN_SEAT) return false;
  if (session.phase === 'blind') {
    const value = BOTS.chooseBlind(BOT_PERSONALITIES[seat], session.hands[seat], session.settings);
    return applyBlind(session, seat, value ? { value } : { action: 'look' }) === null;
  }
  if (session.phase === 'kitty') {
    const ids = G.kittyMode(session.settings) === 'dealer'
      ? BOTS.chooseDealerKittySwap(
        BOT_PERSONALITIES[seat], session.hands[seat], session.kitty, session.settings)
      : BOTS.chooseKittyDiscards(
        BOT_PERSONALITIES[seat], session.hands[seat], session.settings,
        G.kittySizeFor(session.settings));
    return applyKitty(session, seat, ids) === null;
  }
  if (session.phase === 'bidding') {
    const bid = BOTS.chooseBid(BOT_PERSONALITIES[seat], session.hands[seat],
      session.settings, session.rng, publicBotContext(session, seat));
    return applyBid(session, seat, bid) === null;
  }
  const cardId = BOTS.chooseCard(BOT_PERSONALITIES[seat], session.hands[seat], session.trick,
    session.settings, session.spadesBroken, seat, session.rng,
    publicBotContext(session, seat));
  return applyPlay(session, seat, cardId) === null;
}

/* Purpose: deal the next hand from the score screen. Error string or null. */
function nextHand(session) {
  if (session.phase !== 'handEnd') return 'This hand is not scored yet.';
  startHand(session);
  return null;
}

/* Purpose: set the table pace by name. Error string or null. */
function setPace(session, pace) {
  if (!PACES.includes(pace)) return 'Pace must be relaxed, table, or fast.';
  session.pace = pace;
  return null;
}

/*
 * Purpose: copy one card for the browser with its trump reading attached, so
 * a joker or a JJDD deuce paints as trump without the client relearning rules.
 */
function publicCard(session, card) {
  return { ...card, trump: G.isTrump(card, session.settings) };
}

/*
 * Purpose: read the live trick the engine way: the effective suit that was
 * led, so a JJDD deuce reads as spades, and the seat winning it right now.
 * Both are null with no card down. The browser shows this reading and never
 * ranks jokers or deuces itself, so the felt line cannot drift from the rules.
 * A finished trick is not live; its reading rides on lastTrick instead.
 */
function liveTrickReading(session) {
  if (!session.trick.length) return { ledSuit: null, trickWinnerSeat: null };
  const winIdx = G.trickWinner(session.trick, session.settings);
  return {
    ledSuit: G.effectiveSuit(session.trick[0].card, session.settings),
    trickWinnerSeat: session.trick[winIdx].playerIdx,
  };
}

/*
 * Purpose: build the only state the browser may see. Bot cards stay hidden, a
 * human who still owes a blind call sees no cards at all, and kitty cards
 * show only to a human dealer working the trade, because high bidder kitty
 * cards are already in the winner's hand.
 */
function publicState(session) {
  const cardsHidden = session.phase === 'blind'
    && session.blindDecisions[HUMAN_SEAT] === 'pending';
  const humanDealerKitty = session.phase === 'kitty'
    && session.kittyWinnerIdx === HUMAN_SEAT
    && G.kittyMode(session.settings) === 'dealer';
  const liveTrick = liveTrickReading(session);
  return {
    phase: session.phase, handNumber: session.handNumber, dealerIdx: session.dealerIdx,
    settings: { ...session.settings },
    scores: session.scores.slice(), bags: session.bags.slice(),
    roundsWon: session.roundsWon.slice(), history: session.history.slice(),
    selfBid: isSelfBidHand(session), selfBidHand: isSelfBidHand(session),
    blindEligible: session.blindEligible.slice(),
    blindDecision: session.blindDecisions[HUMAN_SEAT],
    blindDecisions: session.blindDecisions.slice(),
    teamBlind: session.teamBlind.map((b) => (b ? { ...b } : null)),
    kittyWinnerIdx: session.kittyWinnerIdx,
    kittyCount: session.kittyCards.length,
    kittyCards: humanDealerKitty
      ? session.kittyCards.map((c) => publicCard(session, c)) : [],
    spadesBroken: session.spadesBroken,
    bidTurn: session.bidTurn, currentTurn: session.currentTurn,
    activeSeat: activeSeat(session), notice: session.notice,
    players: PLAYER_NAMES.map((name, seat) => ({
      seat, name, team: teamOf(seat), isBot: seat !== HUMAN_SEAT,
      cardCount: session.hands[seat].length, books: session.books[seat],
      bid: session.bids[seat], bidLabel: session.bids[seat] ? G.bidLabel(session.bids[seat]) : null,
      blindDecision: session.blindDecisions[seat],
    })),
    yourHand: cardsHidden
      ? [] : G.sortHand(session.hands[HUMAN_SEAT], session.settings)
        .map((c) => publicCard(session, c)),
    legalIds: legalIds(session, HUMAN_SEAT),
    trick: session.trick.map((t) => ({ seat: t.playerIdx, card: publicCard(session, t.card) })),
    ledSuit: liveTrick.ledSuit, trickWinnerSeat: liveTrick.trickWinnerSeat,
    lastTrick: session.lastTrick ? {
      ...session.lastTrick,
      plays: session.lastTrick.plays
        .map((p) => ({ seat: p.seat, card: publicCard(session, p.card) })),
    } : null,
    lastHand: session.lastHand,
    winnerTeam: session.winnerTeam, gameOverReason: session.gameOverReason,
    targetScore: session.settings.targetScore, pace: session.pace,
  };
}

module.exports = {
  HUMAN_SEAT, PLAYER_NAMES, SETTINGS, TARGET_SCORES, GAME_FORMATS, KITTY_MODES,
  sanitizeSettings, isSelfBidHand, createSession, startGame, startHand,
  humanBlind, applyBlind, humanKitty, applyKitty,
  humanBid, applyBid, applyPlay, legalIds, stepBot, advanceAfterTrick,
  nextHand, activeSeat, publicState, seededRng, setPace, PACES,
};
