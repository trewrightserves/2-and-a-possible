/*
 * bot-simulation.js: seeded bot strength measurement, hand by hand.
 *
 * Parts: seeded random numbers, one dealt hand played twice with the teams
 * swapped, a random legal opponent, an optional second bot module as the
 * opponent, and a plain metrics summary.
 * How to run: node test/bot-simulation.js [hands] [seed]
 *   Add --jjdd spade or --jjdd diamond for Joker Joker Deuce Deuce.
 *   Add --versus /path/to/bots.js to play the current bots against another
 *   copy of the bot module instead of the random legal opponent.
 * How to test: the same seed always prints the same numbers.
 *
 * Module purpose: measure bot changes on identical cards instead of trusting
 * how smart a rule sounds. Deck, legal cards, trick winner, and scoring all
 * come from ../game.js, so the simulation can never drift from the real game.
 * Flow: deal one hand from its own seed, play it with the subject bots on
 * team 0, then play the exact same cards again with the subject bots on
 * team 1. The swap cancels most deal luck and seat personality luck.
 * Invariants: a bot sees its own hand, the live trick, and public context
 * only (bids, books, scores, bags, completed tricks). Hidden hands never
 * reach a bot. Hands are independent: scores and bags start at zero, so
 * game level rules like 10 on the first hand and the points target are out
 * of scope here. The random opponent bids with the subject bot bidder and
 * then plays a random legal card, which keeps that comparison about card
 * play. A --versus module bids and plays for itself.
 * Test location: this file, plus the scenario checks in jjdd-bots-test.js.
 */
'use strict';

const path = require('node:path');
const G = require('../game.js');
const CURRENT_BOTS = require('../bots.js');

const SEAT_COUNT = 4;
// One personality per seat, fixed in both legs, so a swap changes which
// module drives a temperament and never the temperament itself.
const SEAT_PERSONALITIES = ['steady', 'bold', 'quiet', 'wildcard'];
const DEFAULT_HANDS = 1000;
const DEFAULT_SEED = 20261212;

/* Purpose: make a repeatable random source from a seed (mulberry32). */
function seededRng(seed) {
  let state = (seed >>> 0) || 1;
  return function nextRandom() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Purpose: one small stable seed per decision, so a module that asks its
 * random source more questions can never shift another seat's cards. */
function decisionSeed(seed, handIndex, seat, step) {
  return (seed ^ Math.imul(handIndex + 1, 2654435761)
    ^ Math.imul(seat + 1, 40503) ^ Math.imul(step + 1, 65599)) >>> 0;
}

/* Purpose: shuffle a copy of a list so the engine deck is never mutated. */
function shuffled(list, rng) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/* Purpose: the random legal opponent. It bids with the subject bidder (see
 * the file header) and plays any legal card with equal chance. */
function randomOpponent(subject) {
  return {
    chooseBid: subject.chooseBid,
    chooseCard(personality, hand, plays, settings, spadesBroken, seat, rng) {
      const legal = G.legalCards(hand, plays, settings, spadesBroken);
      return legal[Math.floor(rng() * legal.length)].id;
    },
  };
}

/*
 * Purpose: play one dealt hand to the end and score it.
 * dealtHands is four hands in seat order and is never mutated. modules is
 * one bot module per seat. Returns per seat bids and books plus the engine
 * score breakdown for each team. Throws when a bot returns an illegal card,
 * because a silent fix here would hide a real bot bug.
 */
function playHand(dealtHands, modules, settings, seed, handIndex, leader) {
  const hands = dealtHands.map((hand) => hand.slice());
  // Bidding runs in seat order from the leader, the way the server runs it,
  // so a later bidder may read the public bids already on the table.
  const bids = [null, null, null, null];
  for (let i = 0; i < SEAT_COUNT; i += 1) {
    const seat = (leader + i) % SEAT_COUNT;
    bids[seat] = modules[seat].chooseBid(
      SEAT_PERSONALITIES[seat], hands[seat].slice(), settings,
      seededRng(decisionSeed(seed, handIndex, seat, 0)),
      { seat, bids: bids.map((b) => (b ? { ...b } : null)), books: [0, 0, 0, 0],
        scores: [0, 0], bags: [0, 0], playedTricks: [], handNumber: 2 });
  }
  const books = [0, 0, 0, 0];
  const playedTricks = [];
  let spadesBroken = false;
  let turn = leader;
  while (hands.some((hand) => hand.length)) {
    const trick = [];
    for (let i = 0; i < SEAT_COUNT; i += 1) {
      const seat = turn;
      // Public context only: what the whole table can already see.
      const context = {
        seat,
        bids: bids.map((bid) => (bid ? { ...bid } : null)),
        books: books.slice(),
        scores: [0, 0],
        bags: [0, 0],
        playedTricks: playedTricks.map((t) => ({
          plays: t.plays.map((p) => ({ playerIdx: p.playerIdx, card: p.card })),
        })),
        handNumber: 2,
      };
      const rng = seededRng(decisionSeed(seed, handIndex, seat, playedTricks.length + 1));
      const cardId = modules[seat].chooseCard(
        SEAT_PERSONALITIES[seat], hands[seat].slice(), trick.slice(),
        settings, spadesBroken, seat, rng, context);
      const legal = G.legalCards(hands[seat], trick, settings, spadesBroken);
      const card = legal.find((c) => c.id === cardId);
      if (!card) throw new Error(`illegal card ${cardId} from seat ${seat} on hand ${handIndex}`);
      hands[seat] = hands[seat].filter((c) => c.id !== card.id);
      trick.push({ playerIdx: seat, card });
      if (G.isTrump(card, settings)) spadesBroken = true;
      turn = (turn + 1) % SEAT_COUNT;
    }
    const winner = trick[G.trickWinner(trick, settings)].playerIdx;
    books[winner] += 1;
    playedTricks.push({ plays: trick });
    turn = winner;
  }
  const results = [0, 1].map((team) => G.scoreTeam(
    [bids[team], bids[team + 2]], [books[team], books[team + 2]], 0));
  return { bids, books, results };
}

/*
 * Purpose: run the duplicate simulation and return subject side metrics.
 * hands counts deals; each deal is played twice, so legs is twice hands.
 * opponent is a bot module, or null for the random legal opponent.
 */
function simulate(options = {}) {
  const hands = options.hands || DEFAULT_HANDS;
  const seed = options.seed === undefined ? DEFAULT_SEED : options.seed;
  const settings = { jjdd: false, kitty: 'off', ...(options.settings || {}) };
  const subject = options.subject || CURRENT_BOTS;
  const opponent = options.opponent || randomOpponent(subject);
  const total = {
    legs: 0, handWins: 0, handTies: 0, scoreDiff: 0, subjectScore: 0,
    opponentScore: 0, subjectSets: 0, opponentSets: 0, subjectBags: 0,
    opponentBags: 0, subjectBooks: 0, subjectBid: 0, opponentBid: 0,
    nilBid: 0, nilMade: 0,
  };
  for (let handIndex = 0; handIndex < hands; handIndex += 1) {
    const deck = shuffled(G.buildDeck(settings),
      seededRng(decisionSeed(seed, handIndex, 0, 999)));
    const handSize = G.handSizeFor(settings);
    const dealt = [0, 1, 2, 3].map((i) => deck.slice(i * handSize, (i + 1) * handSize));
    // The lead rotates with the deal, the way the dealer button moves.
    const leader = (handIndex + 1) % SEAT_COUNT;
    for (const subjectTeam of [0, 1]) {
      const modules = [0, 1, 2, 3].map((seat) => (seat % 2 === subjectTeam ? subject : opponent));
      const { bids, books, results } = playHand(dealt, modules, settings, seed, handIndex, leader);
      const mine = results[subjectTeam];
      const theirs = results[1 - subjectTeam];
      total.legs += 1;
      if (mine.total > theirs.total) total.handWins += 1;
      if (mine.total === theirs.total) total.handTies += 1;
      total.scoreDiff += mine.total - theirs.total;
      total.subjectScore += mine.total;
      total.opponentScore += theirs.total;
      total.subjectSets += mine.set ? 1 : 0;
      total.opponentSets += theirs.set ? 1 : 0;
      total.subjectBags += mine.bagsEarned;
      total.opponentBags += theirs.bagsEarned;
      total.subjectBooks += mine.teamTricks;
      total.subjectBid += mine.teamBid;
      total.opponentBid += theirs.teamBid;
      for (const seat of [subjectTeam, subjectTeam + 2]) {
        if (bids[seat] && bids[seat].kind === 'nil') {
          total.nilBid += 1;
          if (books[seat] === 0) total.nilMade += 1;
        }
      }
    }
  }
  const per = (value) => value / total.legs;
  return {
    deals: hands, legs: total.legs, seed, settings,
    handWinRate: per(total.handWins), handTieRate: per(total.handTies),
    avgScoreDiff: per(total.scoreDiff),
    avgSubjectScore: per(total.subjectScore),
    avgOpponentScore: per(total.opponentScore),
    subjectSetRate: per(total.subjectSets), opponentSetRate: per(total.opponentSets),
    subjectBagsPerHand: per(total.subjectBags), opponentBagsPerHand: per(total.opponentBags),
    subjectBooksPerHand: per(total.subjectBooks),
    subjectBidPerHand: per(total.subjectBid), opponentBidPerHand: per(total.opponentBid),
    nilBid: total.nilBid, nilMade: total.nilMade,
    nilMadeRate: total.nilBid ? total.nilMade / total.nilBid : null,
  };
}

/* Purpose: print one metrics object as readable lines plus one JSON line,
 * so a report can quote the lines and a script can read the JSON. */
function printMetrics(label, m) {
  const pct = (v) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const num = (v) => v.toFixed(2);
  console.log(`${label}: ${m.deals} deals, ${m.legs} legs, seed ${m.seed}, `
    + `jjdd ${m.settings.jjdd ? (m.settings.jjddDeuceHigh || 'spade') : 'off'}`);
  console.log(`  hand win rate ${pct(m.handWinRate)} (ties ${pct(m.handTieRate)})`);
  console.log(`  avg score diff ${num(m.avgScoreDiff)} `
    + `(subject ${num(m.avgSubjectScore)}, opponent ${num(m.avgOpponentScore)})`);
  console.log(`  set rate subject ${pct(m.subjectSetRate)}, opponent ${pct(m.opponentSetRate)}`);
  console.log(`  bags per hand subject ${num(m.subjectBagsPerHand)}, opponent ${num(m.opponentBagsPerHand)}`);
  console.log(`  subject books ${num(m.subjectBooksPerHand)}, bids subject `
    + `${num(m.subjectBidPerHand)} opponent ${num(m.opponentBidPerHand)}`);
  console.log(`  nil bids ${m.nilBid}, made ${m.nilMade} (${pct(m.nilMadeRate)})`);
  console.log(`  JSON ${JSON.stringify(m)}`);
}

/* Purpose: read the command line described in the file header. */
function main(argv) {
  const args = argv.slice();
  let settings = {};
  let opponent = null;
  let label = 'current bots vs random legal';
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--jjdd') {
      const high = args[i + 1];
      if (high !== 'spade' && high !== 'diamond') throw new Error('--jjdd needs spade or diamond');
      settings = { jjdd: true, jjddDeuceHigh: high };
      i += 1;
    } else if (args[i] === '--versus') {
      opponent = require(path.resolve(args[i + 1]));
      label = `current bots vs ${args[i + 1]}`;
      i += 1;
    } else positional.push(args[i]);
  }
  const hands = positional[0] ? Number(positional[0]) : DEFAULT_HANDS;
  const seed = positional[1] ? Number(positional[1]) : DEFAULT_SEED;
  printMetrics(label, simulate({ hands, seed, settings, opponent }));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { simulate, playHand, seededRng, randomOpponent };
