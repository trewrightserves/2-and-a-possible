/*
 * game.js: pure Spades game logic for 2 and a Possible.
 *
 * Parts: cards and decks, House Rule readings, trump ranking, trick winner,
 * legal cards, bids, hand scoring, hand end outcomes, and hand sorting.
 * How to test: node test/jjdd-bots-test.js, plus npm test from the app root.
 *
 * Module purpose: hold every rule in one place with no server state, so the
 * multiplayer server, the solo table, the bots, and the tests all judge a
 * card the exact same way.
 * Flow: callers pass settings in, these functions answer, nothing is stored.
 * Invariants: trumpPower is the single source for trump order, including
 * which JJDD deuce rides higher. Sorting, bots, trick winner, and cut
 * detection inherit it and never rank a deuce on their own. Settings without
 * a JJDD deuce choice, or with a bad one, read as the original spade high
 * order, so older clients and saved settings keep their game.
 * Test location: test/jjdd-bots-test.js and test/e2e-test.js.
 */
'use strict';

const SUITS = ['S', 'H', 'D', 'C'];
const SUIT_LABEL = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs', J: 'Joker' };
const RANK_LABEL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
// The JJDD deuce choice a table may make. Spade high is the original order
// and stays the default. Diamond high swaps only the two deuces.
const JJDD_DEUCE_HIGHS = Object.freeze(['spade', 'diamond']);
// Trump power steps for the four cards above the Ace. Wide steps keep them
// clear of plain ranks, which top out at 14.
const BIG_JOKER_POWER = 1000;
const LITTLE_JOKER_POWER = 990;
const HIGH_DEUCE_POWER = 980;
const LOW_DEUCE_POWER = 970;

// Purpose: short face label for a rank, so 11 reads J and 7 stays 7.
function rankLabel(rank) { return RANK_LABEL[rank] || String(rank); }

// Purpose: build one card object with a stable id and a plain label.
// extra carries the joker name for the two jokers, nothing else.
function makeCard(suit, rank, extra) {
  const card = { suit, rank };
  if (extra) Object.assign(card, extra);
  card.id = extra && extra.joker ? extra.joker : `${suit}${rank}`;
  card.label = extra && extra.joker
    ? (extra.joker === 'BIG' ? 'Big Joker' : 'Little Joker')
    : `${rankLabel(rank)} of ${SUIT_LABEL[suit]}`;
  return card;
}

// The Kitty setting is a mode: 'off', 'highbidder', or 'dealer'. A
// legacy boolean true maps to 'highbidder' (the original kitty) and
// false maps to 'off', so saved settings and older clients keep working.
function kittyMode(settings) {
  const k = settings && settings.kitty;
  if (k === 'dealer' || k === 'highbidder' || k === 'off') return k;
  return k === true ? 'highbidder' : 'off';
}

// Purpose: read which JJDD deuce rides higher at this table. Only the exact
// word diamond changes the order. A missing key from an older client, or any
// bad value, keeps the original spade high order.
function jjddDeuceHigh(settings) {
  return settings && settings.jjddDeuceHigh === 'diamond' ? 'diamond' : 'spade';
}

// Builds the deck for the active House Rules.
// Standard: 52 cards.
// Joker Joker Deuce Deuce: add Big Joker and Little Joker, remove the
// 2 of Hearts and the 2 of Clubs, still 52 cards. The 2 of Spades and
// the 2 of Diamonds stay in and play as top spades (see trumpPower).
// Dealer's Kitty: the full 54 card deck (52 standard plus both jokers),
// nothing removed. Stacked with JJDD the red deuces stay in the deck as
// regular hearts and clubs; JJDD changes only the trump ranking there.
function buildDeck(settings) {
  const deck = [];
  for (const suit of SUITS) for (let rank = 2; rank <= 14; rank++) deck.push(makeCard(suit, rank));
  if (kittyMode(settings) === 'dealer') {
    deck.push(makeCard('J', 0, { joker: 'BIG' }));
    deck.push(makeCard('J', 0, { joker: 'LITTLE' }));
    return deck;
  }
  if (settings && settings.jjdd) {
    const filtered = deck.filter(c => !(c.rank === 2 && (c.suit === 'H' || c.suit === 'C')));
    filtered.push(makeCard('J', 0, { joker: 'BIG' }));
    filtered.push(makeCard('J', 0, { joker: 'LITTLE' }));
    return filtered;
  }
  return deck;
}

// Purpose: cards each player holds. The high bidder kitty holds 4 back.
function handSizeFor(settings) { return kittyMode(settings) === 'highbidder' ? 12 : 13; }
// Purpose: cards in the kitty for the active mode, zero when it is off.
function kittySizeFor(settings) {
  const m = kittyMode(settings);
  return m === 'highbidder' ? 4 : m === 'dealer' ? 2 : 0;
}

// The suit a card counts as for following suit and for trump purposes.
// Jokers always count as spades. Under JJDD, both deuces count as spades,
// so the 2 of Diamonds is a spade, not a diamond.
function effectiveSuit(card, settings) {
  if (card.joker) return 'S';
  if (settings && settings.jjdd && card.rank === 2 && (card.suit === 'S' || card.suit === 'D')) return 'S';
  return card.suit;
}
// Purpose: true when a card counts as trump under the active rules.
function isTrump(card, settings) { return effectiveSuit(card, settings) === 'S'; }

// Purpose: power of a card inside the trump suit. Higher wins. This is the
// single source for trump order, so sorting, bots, trick winner, and cut
// detection all inherit the table choice without ranking a deuce themselves.
// JJDD spade high (the default): Big Joker, Little Joker, 2 of Spades,
// 2 of Diamonds, Ace of Spades on down.
// JJDD diamond high: Big Joker, Little Joker, 2 of Diamonds, 2 of Spades,
// Ace of Spades on down. Only the two deuces swap.
function trumpPower(card, settings) {
  if (card.joker === 'BIG') return BIG_JOKER_POWER;
  if (card.joker === 'LITTLE') return LITTLE_JOKER_POWER;
  if (settings && settings.jjdd && card.rank === 2 && (card.suit === 'S' || card.suit === 'D')) {
    const highSuit = jjddDeuceHigh(settings) === 'diamond' ? 'D' : 'S';
    return card.suit === highSuit ? HIGH_DEUCE_POWER : LOW_DEUCE_POWER;
  }
  return card.rank; // Ace of Spades = 14 down to the lowest spade
}

// Power of a card within a plain (non trump) suit: just its rank.
function suitPower(card) { return card.rank; }

// Returns the index (into plays) of the winning play.
// plays: [{ playerIdx, card }]
function trickWinner(plays, settings) {
  const ledSuit = effectiveSuit(plays[0].card, settings);
  let best = 0;
  for (let i = 1; i < plays.length; i++) {
    const challenger = plays[i].card;
    const holder = plays[best].card;
    const cTrump = isTrump(challenger, settings);
    const hTrump = isTrump(holder, settings);
    if (cTrump && !hTrump) { best = i; continue; }
    if (!cTrump && hTrump) continue;
    if (cTrump && hTrump) {
      if (trumpPower(challenger, settings) > trumpPower(holder, settings)) best = i;
      continue;
    }
    // Neither is trump: only the led suit can win, by rank.
    if (effectiveSuit(challenger, settings) === ledSuit && effectiveSuit(holder, settings) !== ledSuit) { best = i; continue; }
    if (effectiveSuit(challenger, settings) === ledSuit && effectiveSuit(holder, settings) === ledSuit) {
      if (suitPower(challenger) > suitPower(holder)) best = i;
    }
  }
  return best;
}

// True when the trick was CUT: the led suit is not trump and the winning
// card is a trump (a spade, a joker, or a JJDD deuce) played over it.
// A trick led with a spade and won by a bigger spade is not a cut.
function isCutTrick(plays, settings) {
  if (!plays || !plays.length) return false;
  const ledSuit = effectiveSuit(plays[0].card, settings);
  if (ledSuit === 'S') return false;
  const winIdx = trickWinner(plays, settings);
  return isTrump(plays[winIdx].card, settings);
}

// Decides everything that follows from a scored hand. Pure function: the
// server calls it from scoreHand and the tests drive it with constructed
// states.
// Input:
//   handNumber   1 based hand index that was just scored
//   teamBooks    [books taken by team 0, books taken by team 1]
//   totalBooks   books in the hand (13, or 12 with the Kitty)
//   handTotals   [hand score for team 0, hand score for team 1]
//   handSets     [team 0 was set, team 1 was set]
//   scores       game scores AFTER this hand's totals are added
//   targetScore  points target when gameFormat is 'points'
//   gameFormat   'points' | 'bestOf7'
//   roundsWon    [rounds won by team 0, rounds won by team 1] BEFORE this hand
// Returns:
//   bostonTeam     team that took every book, or null
//   tenOnFirstTeam team that took 10 or more books on hand 1, or null
//   roundWinner    Best of 7 round winner, or null (always null in points play)
//   roundsWonAfter rounds won after this hand
//   winnerTeam     game winner, or null when the game continues
//   gameOverReason 'tenOnFirst' | 'bestOf7' | 'target' | null
//
// Exact definitions:
//   Boston: a team takes every book in the hand (13 of 13, or 12 of 12
//   with the Kitty). A celebration only; scoring is unchanged.
//   10 on the first hand: on hand 1 only, a team taking 10 or more books
//   wins the whole game on the spot, in every format.
//   Best of 7 round winner: a set team cannot win the round. Among the
//   teams that were not set, the higher hand score wins the round. A tie
//   between the eligible teams, or both teams being set, gives the round
//   to neither team. First team to 4 rounds won takes the game; the
//   points target never ends a Best of 7 game.
function evaluateHandEnd(input) {
  const { handNumber, teamBooks, totalBooks, handTotals, handSets, scores, targetScore, gameFormat, roundsWon } = input;
  let bostonTeam = null;
  for (let t = 0; t < 2; t++) if (teamBooks[t] === totalBooks) bostonTeam = t;
  let tenOnFirstTeam = null;
  if (handNumber === 1) for (let t = 0; t < 2; t++) if (teamBooks[t] >= 10) tenOnFirstTeam = t;
  let roundWinner = null;
  if (gameFormat === 'bestOf7') {
    const eligible = [0, 1].filter(t => !handSets[t]);
    if (eligible.length === 1) roundWinner = eligible[0];
    else if (eligible.length === 2 && handTotals[0] !== handTotals[1]) roundWinner = handTotals[0] > handTotals[1] ? 0 : 1;
  }
  const roundsWonAfter = [roundsWon[0], roundsWon[1]];
  if (roundWinner !== null) roundsWonAfter[roundWinner] += 1;
  let winnerTeam = null, gameOverReason = null;
  if (tenOnFirstTeam !== null) {
    winnerTeam = tenOnFirstTeam; gameOverReason = 'tenOnFirst';
  } else if (gameFormat === 'bestOf7') {
    for (let t = 0; t < 2; t++) if (roundsWonAfter[t] >= 4) { winnerTeam = t; gameOverReason = 'bestOf7'; }
  } else if ((scores[0] >= targetScore || scores[1] >= targetScore) && scores[0] !== scores[1]) {
    winnerTeam = scores[0] > scores[1] ? 0 : 1; gameOverReason = 'target';
  }
  return { bostonTeam, tenOnFirstTeam, roundWinner, roundsWonAfter, winnerTeam, gameOverReason };
}

// Legal cards from a hand given the current trick (array of plays, may be
// empty when leading). Must follow the led effective suit if able.
// Lead restriction: spades cannot be led until broken, unless the leader
// holds only spades.
function legalCards(hand, plays, settings, spadesBroken) {
  if (!plays || plays.length === 0) {
    if (spadesBroken) return hand.slice();
    const nonSpades = hand.filter(c => !isTrump(c, settings));
    return nonSpades.length ? nonSpades : hand.slice();
  }
  const ledSuit = effectiveSuit(plays[0].card, settings);
  const follow = hand.filter(c => effectiveSuit(c, settings) === ledSuit);
  return follow.length ? follow : hand.slice();
}

// A bid is one of:
//   { kind: 'num', value: 1..13 }
//   { kind: 'nil' }
//   { kind: 'possible' }  the signature "2 and a Possible" bid, counts as 2
//   { kind: 'blind', value: 6..10 }  a Blind Bids team bid, declared before
//        the declarer saw any cards. It is the whole TEAM bid for the hand.
//   { kind: 'blindCovered' }  the blind declarer's partner. Counts as 0:
//        the partner adds no bid of their own on a blind hand.
function bidValue(bid) {
  if (!bid) return 0;
  if (bid.kind === 'num') return bid.value;
  if (bid.kind === 'possible') return 2;
  if (bid.kind === 'blind') return bid.value;
  return 0; // nil and blindCovered
}

// Purpose: read a client bid message into a bid object, or null when the
// message names no bid the game accepts. Blind bids have their own route.
function parseBid(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.bidKind === 'nil') return { kind: 'nil' };
  if (msg.bidKind === 'possible') return { kind: 'possible' };
  const v = msg.bidValue | 0;
  if (msg.bidKind === 'num' && v >= 1 && v <= 13) return { kind: 'num', value: v };
  return null;
}

// Purpose: plain words for a bid, for score sheets and seat plates.
function bidLabel(bid) {
  if (!bid) return 'no bid';
  if (bid.kind === 'nil') return 'Nil';
  if (bid.kind === 'possible') return '2 and a Possible';
  if (bid.kind === 'blind') return `Blind ${bid.value}`;
  if (bid.kind === 'blindCovered') return 'Blind (team)';
  return String(bid.value);
}

// Scores one team for one hand.
// bids: [bidForSeatA, bidForSeatB] for the team's two players (either may be null in unit tests)
// tricks: [tricksWonBySeatA, tricksWonBySeatB]
// bagsBefore: the team's cumulative sandbags before this hand
// Returns a full breakdown so the client and the tests can show the math.
//
// Rules implemented:
//   Team bid = sum of numeric bid values (Nil counts 0, Possible counts 2).
//   Make the team bid: 10 x bid + 1 per overtrick. Overtricks are sandbags.
//   Every 10 cumulative sandbags: minus 100 (applied when a multiple of 10 is crossed).
//   Miss the team bid: minus 10 x bid (the team is set). Sandbags are not added on a set.
//   Nil: +100 if that player took 0 tricks, else minus 100. A Nil player's
//        tricks still count toward the team total for the partner's bid.
//   2 and a Possible (per player who bid it):
//        3 or more personal tricks: +20 bonus to the team.
//        Exactly 2 personal tricks: no bonus, no penalty. The bid is made.
//        0 or 1 personal tricks: minus 20. The missed guarantee does not by
//        itself set the team; the team set is decided by team tricks vs team bid.
//   Blind bid (a team bid, so at most one per team; the partner's bid is
//   blindCovered and adds 0, which makes teamBid equal the blind number):
//        Team makes the bid: the blind books pay double. That is an extra
//        10 points per blind book on top of the normal 10, so a made
//        Blind 7 scores 140 plus overtricks at 1 point each, with sandbag
//        accounting exactly as usual.
//        Team is set: minus 10 per bid book as usual. The set penalty is
//        NOT doubled.
function scoreTeam(bids, tricks, bagsBefore) {
  const teamBid = bids.reduce((sum, b) => sum + bidValue(b), 0);
  const blindValue = bids.reduce((sum, b) => sum + (b && b.kind === 'blind' ? b.value : 0), 0);
  const teamTricks = tricks[0] + tricks[1];
  let base = 0;
  let bagsEarned = 0;
  let set = false;
  let blindAdj = 0;
  if (teamBid > 0) {
    if (teamTricks >= teamBid) {
      bagsEarned = teamTricks - teamBid;
      blindAdj = 10 * blindValue; // the double pay on the blind books
      base = 10 * teamBid + bagsEarned + blindAdj;
    } else {
      base = -10 * teamBid;
      set = true;
      bagsEarned = 0;
    }
  }
  let nilAdj = 0;
  const nilResults = [];
  bids.forEach((b, i) => {
    if (b && b.kind === 'nil') {
      const ok = tricks[i] === 0;
      nilResults.push({ seat: i, ok });
      nilAdj += ok ? 100 : -100;
    }
  });
  let possibleAdj = 0;
  const possibleResults = [];
  bids.forEach((b, i) => {
    if (b && b.kind === 'possible') {
      let adj = 0;
      if (tricks[i] >= 3) adj = 20;
      else if (tricks[i] < 2) adj = -20;
      possibleResults.push({ seat: i, tricks: tricks[i], adj });
      possibleAdj += adj;
    }
  });
  const bagsAfter = bagsBefore + (set ? 0 : bagsEarned);
  const bagPenalty = (Math.floor(bagsAfter / 10) - Math.floor(bagsBefore / 10)) * 100;
  const total = base + nilAdj + possibleAdj - bagPenalty;
  return {
    teamBid, teamTricks, base, set,
    bagsEarned: set ? 0 : bagsEarned, bagsBefore, bagsAfter, bagPenalty,
    nilAdj, nilResults, possibleAdj, possibleResults, blindAdj, blindValue, total,
  };
}

// Scores one team for a "First Hand Bids Itself" hand (House Rule).
// There are no bids on that hand: the team's bid IS the number of books
// the team actually took, so the hand can never be set and there are no
// overtricks. Exact scoring: 10 points per book taken, no sandbags earned
// (bagsAfter equals bagsBefore, so no sandbag penalty can land on this
// hand), no Nil and no Possible adjustments. Same breakdown shape as
// scoreTeam so the client and tests read it the same way.
function scoreSelfBidTeam(tricks, bagsBefore) {
  const teamTricks = tricks[0] + tricks[1];
  return {
    teamBid: teamTricks, teamTricks, base: 10 * teamTricks, set: false,
    bagsEarned: 0, bagsBefore, bagsAfter: bagsBefore, bagPenalty: 0,
    nilAdj: 0, nilResults: [], possibleAdj: 0, possibleResults: [],
    blindAdj: 0, blindValue: 0,
    total: 10 * teamTricks, selfBid: true,
  };
}

// Applies a book adjustment (Renege Call Outs penalty) to a team's pair
// of per seat trick counts. adj is 0 or negative (books lost). Books are
// deducted from the seat that took more books first; the pair total
// never drops below 0. Returns a new pair for the scoring functions, so
// bid judging, Boston, and 10 on the first hand all see the adjusted
// count. The raw per seat counts stay untouched for display.
function adjustTeamTricks(tricks, adj) {
  const out = [tricks[0], tricks[1]];
  if (!adj || adj >= 0) return out;
  let cut = Math.min(-adj, out[0] + out[1]);
  const order = out[0] >= out[1] ? [0, 1] : [1, 0];
  for (const i of order) {
    const d = Math.min(cut, out[i]);
    out[i] -= d; cut -= d;
  }
  return out;
}

// Sort a hand for display: spades (trump) first by power, then other suits.
function sortHand(hand, settings) {
  const suitOrder = { S: 0, H: 1, D: 2, C: 3, J: 0 };
  return hand.slice().sort((a, b) => {
    const ea = effectiveSuit(a, settings), eb = effectiveSuit(b, settings);
    if (ea !== eb) return suitOrder[ea] - suitOrder[eb];
    if (ea === 'S') return trumpPower(b, settings) - trumpPower(a, settings);
    return b.rank - a.rank;
  });
}

module.exports = {
  SUITS, SUIT_LABEL, JJDD_DEUCE_HIGHS, jjddDeuceHigh,
  buildDeck, kittyMode, handSizeFor, kittySizeFor,
  effectiveSuit, isTrump, trumpPower, trickWinner, isCutTrick, evaluateHandEnd, legalCards,
  bidValue, parseBid, bidLabel, scoreTeam, scoreSelfBidTeam, adjustTeamTricks, sortHand, rankLabel,
};
