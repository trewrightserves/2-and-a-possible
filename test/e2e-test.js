'use strict';
// 2 and a Possible: end to end test.
// Part 1 unit checks the pure logic in game.js (scoring math, JJDD ranking,
// follow suit, kitty deck shape). Part 2 spawns the real server and drives
// WebSocket clients: a scripted 4 human hand with Nil and the signature bid,
// a JJDD plus Kitty bot game played all the way to a winner, and a rejoin.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const G = require('../game');
const BOTS = require('../bots');

const PORT = 3217;
const WSURL = `ws://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra !== undefined ? ' - got: ' + JSON.stringify(extra) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, desc, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (fn()) return true; await sleep(100); }
  throw new Error('timeout waiting for: ' + desc);
}
const C = (suit, rank, joker) => {
  const card = { suit, rank, id: joker ? joker : `${suit}${rank}` };
  if (joker) card.joker = joker;
  card.label = card.id;
  return card;
};
const num = v => ({ kind: 'num', value: v });
const nil = { kind: 'nil' };
const possible = { kind: 'possible' };

function unitTests() {
  console.log('\nUNIT - deck shape');
  const std = G.buildDeck({});
  check('standard deck has 52 cards', std.length === 52, std.length);
  check('standard deck ids are unique', new Set(std.map(c => c.id)).size === 52);
  const jj = G.buildDeck({ jjdd: true });
  check('JJDD deck has 52 cards', jj.length === 52, jj.length);
  check('JJDD deck ids are unique', new Set(jj.map(c => c.id)).size === 52);
  check('JJDD has both jokers', jj.some(c => c.joker === 'BIG') && jj.some(c => c.joker === 'LITTLE'));
  check('JJDD removes 2 of Hearts and 2 of Clubs', !jj.some(c => c.id === 'H2') && !jj.some(c => c.id === 'C2'));
  check('JJDD keeps both trump deuces', jj.some(c => c.id === 'S2') && jj.some(c => c.id === 'D2'));
  check('kitty hand size is 12 and kitty is 4', G.handSizeFor({ kitty: true }) === 12 && G.kittySizeFor({ kitty: true }) === 4);
  check('standard hand size is 13 and no kitty', G.handSizeFor({}) === 13 && G.kittySizeFor({}) === 0);

  console.log('\nUNIT - kitty modes and the Dealer\u2019s Kitty deck');
  check('kitty mode reads the three modes and maps legacy booleans', G.kittyMode({}) === 'off' && G.kittyMode({ kitty: false }) === 'off' && G.kittyMode({ kitty: true }) === 'highbidder' && G.kittyMode({ kitty: 'highbidder' }) === 'highbidder' && G.kittyMode({ kitty: 'dealer' }) === 'dealer' && G.kittyMode({ kitty: 'bogus' }) === 'off');
  check('dealer kitty hand size is 13 and kitty is 2', G.handSizeFor({ kitty: 'dealer' }) === 13 && G.kittySizeFor({ kitty: 'dealer' }) === 2);
  check('high bidder kitty hand size is 12 and kitty is 4 by name too', G.handSizeFor({ kitty: 'highbidder' }) === 12 && G.kittySizeFor({ kitty: 'highbidder' }) === 4);
  const dk = G.buildDeck({ kitty: 'dealer' });
  check('dealer deck is the full 54 cards with unique ids', dk.length === 54 && new Set(dk.map(c => c.id)).size === 54, dk.length);
  check('dealer deck has both jokers and keeps the red deuces in', dk.some(c => c.joker === 'BIG') && dk.some(c => c.joker === 'LITTLE') && dk.some(c => c.id === 'H2') && dk.some(c => c.id === 'C2'));
  const dset = { kitty: 'dealer' };
  check('dealer deck without JJDD: jokers are the two highest spades', G.effectiveSuit(C('J', 0, 'BIG'), dset) === 'S' && G.trumpPower(C('J', 0, 'BIG'), dset) > G.trumpPower(C('J', 0, 'LITTLE'), dset) && G.trumpPower(C('J', 0, 'LITTLE'), dset) > G.trumpPower(C('S', 14), dset));
  check('dealer deck without JJDD: every deuce is a plain card in its own suit', G.effectiveSuit(C('D', 2), dset) === 'D' && G.effectiveSuit(C('H', 2), dset) === 'H' && G.effectiveSuit(C('C', 2), dset) === 'C' && G.effectiveSuit(C('S', 2), dset) === 'S');
  const dkj = G.buildDeck({ kitty: 'dealer', jjdd: true });
  check('dealer deck stacked with JJDD is still the full 54, red deuces in', dkj.length === 54 && new Set(dkj.map(c => c.id)).size === 54 && dkj.some(c => c.id === 'H2') && dkj.some(c => c.id === 'C2'), dkj.length);
  const dkjs = { kitty: 'dealer', jjdd: true };
  check('dealer deck stacked with JJDD: trump deuces count as spades, red deuces do not', G.effectiveSuit(C('S', 2), dkjs) === 'S' && G.effectiveSuit(C('D', 2), dkjs) === 'S' && G.effectiveSuit(C('H', 2), dkjs) === 'H' && G.effectiveSuit(C('C', 2), dkjs) === 'C');
  check('dealer deck stacked with JJDD: the JJDD trump order holds at the top', G.trumpPower(C('J', 0, 'BIG'), dkjs) > G.trumpPower(C('J', 0, 'LITTLE'), dkjs) && G.trumpPower(C('J', 0, 'LITTLE'), dkjs) > G.trumpPower(C('S', 2), dkjs) && G.trumpPower(C('S', 2), dkjs) > G.trumpPower(C('D', 2), dkjs) && G.trumpPower(C('D', 2), dkjs) > G.trumpPower(C('S', 14), dkjs));

  console.log('\nUNIT - JJDD trump ranking');
  const s = { jjdd: true };
  check('Big Joker over Little Joker', G.trumpPower(C('J', 0, 'BIG'), s) > G.trumpPower(C('J', 0, 'LITTLE'), s));
  check('Little Joker over 2 of Spades', G.trumpPower(C('J', 0, 'LITTLE'), s) > G.trumpPower(C('S', 2), s));
  check('2 of Spades over 2 of Diamonds', G.trumpPower(C('S', 2), s) > G.trumpPower(C('D', 2), s));
  check('2 of Diamonds over Ace of Spades', G.trumpPower(C('D', 2), s) > G.trumpPower(C('S', 14), s));
  check('2 of Diamonds counts as a spade under JJDD', G.effectiveSuit(C('D', 2), s) === 'S');
  check('2 of Diamonds is a diamond in standard play', G.effectiveSuit(C('D', 2), {}) === 'D');

  console.log('\nUNIT - trick winner');
  const plays = (...cards) => cards.map((card, i) => ({ playerIdx: i, card }));
  check('JJDD: 2 of Diamonds cuts a led Ace of Hearts', G.trickWinner(plays(C('H', 14), C('D', 2), C('H', 13), C('C', 14)), s) === 1);
  check('JJDD: Big Joker takes a trick over the 2 of Spades', G.trickWinner(plays(C('S', 2), C('J', 0, 'BIG'), C('S', 14), C('S', 13)), s) === 1);
  check('JJDD: Little Joker beats Ace of Spades', G.trickWinner(plays(C('S', 14), C('J', 0, 'LITTLE'), C('S', 13), C('S', 12)), s) === 1);
  check('standard: Ace of Spades trumps a led King of Diamonds', G.trickWinner(plays(C('D', 13), C('D', 2), C('S', 14), C('D', 12)), {}) === 2);
  check('standard: highest led suit wins with no trump', G.trickWinner(plays(C('H', 10), C('H', 12), C('C', 14), C('H', 9)), {}) === 1);
  check('off suit Ace cannot win', G.trickWinner(plays(C('H', 10), C('C', 14), C('H', 9), C('D', 14)), {}) === 0);

  console.log('\nUNIT - follow suit and lead rules');
  check('must follow led suit', JSON.stringify(G.legalCards([C('H', 5), C('S', 3)], plays(C('H', 9)), {}, false).map(c => c.id)) === '["H5"]');
  check('JJDD: 2 of Diamonds does not follow diamonds (it is a spade)', JSON.stringify(G.legalCards([C('D', 2), C('H', 5)], plays(C('D', 9)), s, false).map(c => c.id)) === '["D2","H5"]');
  check('JJDD: 2 of Diamonds must follow a spade lead', JSON.stringify(G.legalCards([C('D', 2), C('H', 5)], plays(C('S', 9)), s, false).map(c => c.id)) === '["D2"]');
  check('cannot lead spades before they break', JSON.stringify(G.legalCards([C('S', 14), C('H', 4)], [], {}, false).map(c => c.id)) === '["H4"]');
  check('all spade hand may lead spades', G.legalCards([C('S', 14), C('S', 4)], [], {}, false).length === 2);
  check('broken spades may be led', G.legalCards([C('S', 14), C('H', 4)], [], {}, true).length === 2);

  console.log('\nUNIT - scoring');
  let r = G.scoreTeam([num(4), num(3)], [5, 3], 0);
  check('make bid: 10x bid plus overtricks', r.total === 71 && r.bagsEarned === 1, r);
  r = G.scoreTeam([num(5), num(4)], [3, 3], 0);
  check('missed bid is a set at minus 10x', r.total === -90 && r.set === true, r);
  r = G.scoreTeam([nil, num(5)], [0, 6], 0);
  check('Nil made pays 100 on top of partner bid', r.total === 151, r);
  r = G.scoreTeam([nil, num(5)], [1, 5], 0);
  check('Nil busted costs 100 (the busted trick still counts for the team: 51 minus 100)', r.total === -49 && r.nilAdj === -100, r);
  r = G.scoreTeam([possible, num(4)], [2, 4], 0);
  check('Possible with exactly 2: bid made, no bonus, no penalty', r.total === 60 && r.possibleAdj === 0, r);
  r = G.scoreTeam([possible, num(4)], [3, 3], 0);
  check('Possible with 3 or more pays the 20 bonus', r.total === 80 && r.possibleAdj === 20, r);
  r = G.scoreTeam([possible, num(4)], [1, 5], 0);
  check('Possible under 2 costs 20 but does not set the team', r.total === 40 && r.possibleAdj === -20 && r.set === false, r);
  r = G.scoreTeam([num(3), num(3)], [4, 3], 9);
  check('tenth sandbag triggers the 100 penalty', r.total === -39 && r.bagPenalty === 100 && r.bagsAfter === 10, r);
  r = G.scoreTeam([nil, nil], [0, 0], 0);
  check('double Nil made pays 200', r.total === 200, r);
  r = G.scoreTeam([num(6), num(6)], [6, 6], 5);
  check('exact bid, no bags, no penalty', r.total === 120 && r.bagsEarned === 0, r);

  console.log('\nUNIT - First Hand Bids Itself scoring');
  r = G.scoreSelfBidTeam([4, 3], 9);
  check('self bid hand: bid equals books, 10 points per book', r.total === 70 && r.teamBid === 7 && r.teamTricks === 7 && r.base === 70, r);
  check('self bid hand: no sandbags earned, bag count does not move, no penalty at 9 bags', r.bagsEarned === 0 && r.bagsAfter === 9 && r.bagPenalty === 0, r);
  check('self bid hand: never a set, no Nil or Possible adjustments', r.set === false && r.nilAdj === 0 && r.possibleAdj === 0, r);
  r = G.scoreSelfBidTeam([0, 0], 0);
  check('self bid hand: a team taking zero books scores 0 and is not set', r.total === 0 && r.set === false, r);
  r = G.scoreSelfBidTeam([7, 6], 0);
  check('self bid hand: taking all 13 books scores 130', r.total === 130 && r.teamBid === 13, r);

  console.log('\nUNIT - Blind Bids scoring (a blind bid is a team bid)');
  const blindBid = v => ({ kind: 'blind', value: v });
  const coveredBid = { kind: 'blindCovered' };
  check('blind bid value counts in full, covered partner adds 0', G.bidValue(blindBid(7)) === 7 && G.bidValue(coveredBid) === 0);
  check('blind bid labels read as a team bid', G.bidLabel(blindBid(7)) === 'Blind 7' && G.bidLabel(coveredBid) === 'Blind (team)');
  r = G.scoreTeam([blindBid(7), coveredBid], [2, 5], 0);
  check('Blind 7 is the team total: made on combined books even though the declarer took only 2', r.teamBid === 7 && r.teamTricks === 7, r);
  check('made Blind 7 pays double on the blind books: 140', r.total === 140 && r.blindAdj === 70, r);
  r = G.scoreTeam([blindBid(7), coveredBid], [4, 5], 0);
  check('made Blind 7 with 2 overtricks: 142 and 2 sandbags', r.total === 142 && r.bagsEarned === 2 && r.blindAdj === 70, r);
  r = G.scoreTeam([blindBid(7), coveredBid], [3, 3], 0);
  check('set on a blind bid costs the normal rate, not doubled: minus 70', r.total === -70 && r.set === true && r.blindAdj === 0, r);
  r = G.scoreTeam([blindBid(6), coveredBid], [6, 0], 4);
  check('Blind 6 made exactly: 120, bags untouched', r.total === 120 && r.bagsAfter === 4, r);
  check('bot calls Blind 6 only on a strong hand', BOTS.chooseBlind('steady', [C('J', 0, 'BIG'), C('S', 14), C('S', 13), C('H', 14), C('D', 14), C('C', 14), C('S', 12), C('H', 4), C('D', 5), C('C', 6), C('H', 7), C('D', 8), C('C', 9)], { jjdd: true }) === 6);
  check('bot looks on a weak hand instead of calling blind', BOTS.chooseBlind('steady', [C('H', 3), C('D', 4), C('C', 5), C('H', 6), C('D', 7), C('C', 8), C('H', 9), C('D', 10), C('C', 3), C('H', 2), C('D', 3), C('C', 4), C('S', 3)], { jjdd: true }) === null);

  console.log('\nUNIT - cut detection');
  check('a spade played over a non spade lead and winning is a cut', G.isCutTrick(plays(C('H', 14), C('H', 5), C('S', 3), C('H', 12)), {}) === true);
  check('a spade led trick won by a bigger spade is not a cut', G.isCutTrick(plays(C('S', 9), C('S', 14), C('H', 5), C('D', 5)), {}) === false);
  check('a trick won by the led suit is not a cut', G.isCutTrick(plays(C('H', 10), C('H', 12), C('C', 14), C('H', 9)), {}) === false);
  check('off suit high cards cannot cut a trick', G.isCutTrick(plays(C('H', 10), C('C', 14), C('D', 14), C('H', 9)), {}) === false);
  check('JJDD: the 2 of Diamonds cutting hearts is a cut', G.isCutTrick(plays(C('H', 14), C('D', 2), C('H', 13), C('C', 14)), s) === true);
  check('JJDD: a trick led with the 2 of Diamonds counts as a spade lead, not a cut', G.isCutTrick(plays(C('D', 2), C('S', 14), C('H', 13), C('C', 14)), s) === false);

  console.log('\nUNIT - hand end evaluation (Boston, 10 on the first hand, formats)');
  const ev = over => G.evaluateHandEnd(Object.assign({
    handNumber: 3, teamBooks: [7, 6], totalBooks: 13,
    handTotals: [71, -40], handSets: [false, true],
    scores: [200, 100], targetScore: 500, gameFormat: 'points', roundsWon: [0, 0],
  }, over || {}));
  let e = ev();
  check('plain hand: no Boston, no 10 on first, no winner, no round in points play', e.bostonTeam === null && e.tenOnFirstTeam === null && e.winnerTeam === null && e.roundWinner === null, e);
  e = ev({ teamBooks: [13, 0] });
  check('Boston: taking all 13 books flags the Boston team', e.bostonTeam === 0, e);
  e = ev({ teamBooks: [12, 0], totalBooks: 12 });
  check('Boston with the Kitty: taking all 12 books flags the Boston team', e.bostonTeam === 0, e);
  e = ev({ teamBooks: [12, 1], totalBooks: 13 });
  check('12 of 13 books is not a Boston', e.bostonTeam === null, e);
  e = ev({ handNumber: 1, teamBooks: [10, 3], scores: [100, 30] });
  check('10 on the first hand: 10 books on hand 1 wins the game on the spot', e.tenOnFirstTeam === 0 && e.winnerTeam === 0 && e.gameOverReason === 'tenOnFirst', e);
  e = ev({ handNumber: 1, teamBooks: [3, 11], totalBooks: 12, scores: [30, 110] });
  check('10 on the first hand with the Kitty: 11 of 12 on hand 1 also wins it', e.tenOnFirstTeam === 1 && e.winnerTeam === 1 && e.gameOverReason === 'tenOnFirst', e);
  e = ev({ handNumber: 2, teamBooks: [11, 2], scores: [110, 20] });
  check('11 books on hand 2 is not a 10 on the first hand win', e.tenOnFirstTeam === null && e.winnerTeam === null, e);
  e = ev({ handNumber: 1, teamBooks: [9, 4], scores: [90, 40] });
  check('9 books on hand 1 does not trigger the auto win', e.tenOnFirstTeam === null && e.winnerTeam === null, e);
  e = ev({ handNumber: 1, teamBooks: [10, 3], gameFormat: 'bestOf7', scores: [100, 30], roundsWon: [0, 0], handTotals: [100, 30], handSets: [false, false] });
  check('10 on the first hand wins even in Best of 7', e.winnerTeam === 0 && e.gameOverReason === 'tenOnFirst', e);
  e = ev({ scores: [510, 300] });
  check('points format: crossing the target with the higher score wins, reason target', e.winnerTeam === 0 && e.gameOverReason === 'target', e);
  e = ev({ scores: [510, 510] });
  check('points format: a dead tie at the target plays on', e.winnerTeam === null, e);
  e = ev({ gameFormat: 'bestOf7', scores: [900, 100] });
  check('Best of 7: the points target never ends the game', e.winnerTeam === null && e.gameOverReason === null, e);
  e = ev({ gameFormat: 'bestOf7' });
  check('Best of 7: higher hand score wins the round', e.roundWinner === 0 && e.roundsWonAfter[0] === 1, e);
  e = ev({ gameFormat: 'bestOf7', handTotals: [-20, 30], handSets: [true, false] });
  check('Best of 7: the only team not set wins the round', e.roundWinner === 1, e);
  e = ev({ gameFormat: 'bestOf7', handTotals: [140, 30], handSets: [true, false] });
  check('Best of 7: a set team cannot win the round even with the higher hand score', e.roundWinner === 1, e);
  e = ev({ gameFormat: 'bestOf7', handTotals: [50, 50], handSets: [false, false] });
  check('Best of 7: a tied hand score gives the round to neither team', e.roundWinner === null && e.roundsWonAfter[0] === 0 && e.roundsWonAfter[1] === 0, e);
  e = ev({ gameFormat: 'bestOf7', handTotals: [-60, -20], handSets: [true, true] });
  check('Best of 7: both teams set gives the round to neither team', e.roundWinner === null, e);
  e = ev({ gameFormat: 'bestOf7', roundsWon: [3, 2] });
  check('Best of 7: the 4th round won ends the game, reason bestOf7', e.winnerTeam === 0 && e.gameOverReason === 'bestOf7' && e.roundsWonAfter[0] === 4, e);
  e = ev({ gameFormat: 'bestOf7', roundsWon: [3, 3], handTotals: [10, 90], handSets: [false, false] });
  check('Best of 7: at 3 rounds all, the round winner takes the game', e.winnerTeam === 1 && e.gameOverReason === 'bestOf7', e);

  console.log('\nUNIT - renege book adjustments');
  check('no adjustment leaves the pair untouched', JSON.stringify(G.adjustTeamTricks([5, 4], 0)) === '[5,4]');
  check('minus 3 books comes off the higher seat first', JSON.stringify(G.adjustTeamTricks([5, 4], -3)) === '[2,4]', G.adjustTeamTricks([5, 4], -3));
  check('minus 6 books drains the higher seat then the other', JSON.stringify(G.adjustTeamTricks([5, 4], -6)) === '[0,3]', G.adjustTeamTricks([5, 4], -6));
  check('adjustment floors the team at zero books', JSON.stringify(G.adjustTeamTricks([1, 1], -3)) === '[0,0]', G.adjustTeamTricks([1, 1], -3));
  check('adjusted books feed scoring: a made bid can be set by losing 3 books', (() => { const adj = G.adjustTeamTricks([4, 3], -3); const rr = G.scoreTeam([num(4), num(3)], adj, 0); return rr.teamTricks === 4 && rr.set === true && rr.total === -70; })());

  console.log('\nUNIT - bots');
  const strong = [C('J', 0, 'BIG'), C('S', 14), C('S', 13), C('H', 14), C('D', 14), C('C', 14), C('S', 12), C('H', 4), C('D', 5), C('C', 6), C('H', 7), C('D', 8), C('C', 9)];
  const weak = [C('H', 3), C('D', 4), C('C', 5), C('H', 6), C('D', 7), C('C', 8), C('H', 9), C('D', 10), C('C', 3), C('H', 2), C('D', 3), C('C', 4), C('S', 3)];
  check('bot rates a strong hand above a weak one', BOTS.estimateTricks(strong, s) > BOTS.estimateTricks(weak, s) + 2, [BOTS.estimateTricks(strong, s), BOTS.estimateTricks(weak, s)]);
  const bid = BOTS.chooseBid('steady', strong, s, () => 0.99);
  check('bot bid is a valid bid object', !!G.parseBid(bid.kind === 'num' ? { bidKind: 'num', bidValue: bid.value } : { bidKind: bid.kind }), bid);
  const pick = BOTS.chooseCard('steady', [C('H', 5), C('S', 3), C('H', 12)], plays(C('H', 9)), {}, false, 1, () => 0.5);
  check('bot follows suit when it can', pick === 'H5' || pick === 'H12', pick);

  console.log('\nUNIT - bot Dealer\u2019s Kitty trades');
  const dkHand = [C('H', 3), C('C', 4), C('D', 5), C('H', 9), C('S', 8), C('S', 14), C('D', 12), C('C', 11), C('H', 13), C('D', 14), C('C', 6), C('S', 5), C('H', 7)];
  check('bot dealer trades its weakest card for a joker in the kitty, and nothing for a 2', JSON.stringify(BOTS.chooseDealerKittySwap('steady', dkHand, [C('J', 0, 'BIG'), C('H', 2)], dset)) === '["H3"]', BOTS.chooseDealerKittySwap('steady', dkHand, [C('J', 0, 'BIG'), C('H', 2)], dset));
  check('bot dealer keeps its hand when the kitty offers nothing stronger', BOTS.chooseDealerKittySwap('steady', dkHand, [C('H', 2), C('C', 2)], dset).length === 0, BOTS.chooseDealerKittySwap('steady', dkHand, [C('H', 2), C('C', 2)], dset));
  check('bot dealer trades two when both kitty cards beat its two weakest', JSON.stringify(BOTS.chooseDealerKittySwap('steady', dkHand, [C('S', 13), C('D', 13)], dset)) === '["H3","C4"]', BOTS.chooseDealerKittySwap('steady', dkHand, [C('S', 13), C('D', 13)], dset));
  check('bot dealer never trades away a trump for a plain card', BOTS.chooseDealerKittySwap('steady', [C('S', 3), C('H', 14), C('D', 14), C('C', 14), C('H', 13), C('D', 13), C('C', 13), C('H', 12), C('D', 12), C('C', 12), C('H', 11), C('D', 11), C('C', 11)], [C('H', 10), C('D', 10)], dset).length === 0);
}

class Client {
  constructor(name, url) { this.name = name; this.url = url || WSURL; this.inbox = []; this.state = null; this.waiters = []; this.token = null; this.id = null; this.errors = []; }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('ws error ' + this.name)));
      this.ws.addEventListener('message', ev => {
        const msg = JSON.parse(ev.data.toString());
        this.inbox.push(msg);
        if (msg.type === 'state') this.state = msg;
        if (msg.type === 'joined') { this.token = msg.token; this.id = msg.playerId; this.joined = msg; }
        if (msg.type === 'error') this.errors.push(msg.message);
        this.waiters = this.waiters.filter(w => { if (w.pred(msg)) { w.resolve(msg); return false; } return true; });
      });
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  waitMsg(pred, desc, timeout = 15000) {
    const found = this.inbox.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      this.waiters.push({ pred, resolve });
      setTimeout(() => reject(new Error(`timeout waiting for ${desc} (${this.name})`)), timeout);
    });
  }
  async waitFor(pred, desc, timeout = 30000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (this.state && pred(this.state)) return this.state;
      await sleep(90);
    }
    throw new Error(`timeout waiting for state: ${desc} (${this.name}); last phase=${this.state && this.state.phase}`);
  }
  close() { try { this.ws.close(); } catch {} }
}

// Drives one human client through whatever phase is live.
// plan: { bid(state) -> msg, blind(state) -> msg or null, card(state) -> id,
//         onPhase(state) optional }
function autoplay(client, plan) {
  const acted = { bid: -1, kitty: -1, next: -1, blind: -1 };
  let lastHandNo = 0;
  const timer = setInterval(() => {
    const s = client.state;
    if (!s) return;
    // A restart (playAgain after a hand 1 blowout) returns the room to
    // the lobby and hand numbers start over at 1. The acted guards are
    // keyed by hand number, so they must reset or nobody ever bids in
    // the restarted game.
    if (s.phase === 'lobby' || s.handNumber < lastHandNo) {
      acted.bid = -1; acted.kitty = -1; acted.next = -1; acted.blind = -1;
      lastHandNo = 0;
    }
    if (typeof s.handNumber === 'number') lastHandNo = Math.max(lastHandNo, s.handNumber);
    try {
      if (plan.onPhase) plan.onPhase(s);
      if (s.phase === 'blind' && s.you.blindDecision === 'pending' && acted.blind !== s.handNumber && plan.blind) {
        const m = plan.blind(s);
        if (m) { acted.blind = s.handNumber; client.send(m); }
      }
      if (s.phase === 'bidding' && s.bidTurn === s.you.seat && !s.you.bid && acted.bid !== s.handNumber) {
        acted.bid = s.handNumber;
        client.send(plan.bid ? plan.bid(s) : { type: 'bid', bidKind: 'num', bidValue: 3 });
      }
      if (s.phase === 'kitty' && s.kittyWinnerIdx === s.you.seat && acted.kitty !== s.handNumber) {
        acted.kitty = s.handNumber;
        if (s.settings.kitty === 'dealer') client.send({ type: 'kittySwap', cardIds: plan.kittySwap ? plan.kittySwap(s) : [] });
        else client.send({ type: 'kittyDiscard', cardIds: s.you.hand.slice(0, 4).map(c => c.id) });
      }
      if (s.phase === 'playing' && s.currentTurn === s.you.seat && s.you.legal.length) {
        client.send({ type: 'playCard', cardId: plan.card ? plan.card(s) : s.you.legal[0] });
      }
      if (s.phase === 'handEnd' && s.isHost && acted.next !== s.handNumber) {
        acted.next = s.handNumber;
        setTimeout(() => client.send({ type: 'nextHand' }), 120);
      }
    } catch (e) { /* next tick retries */ }
  }, 80);
  return () => clearInterval(timer);
}

// Plays a card that follows suit when able (never reneges), for tests
// where the toggle makes every card clickable.
function followCard(client) {
  const s = client.state;
  const hand = s.you.hand;
  if (!s.trick.length) return s.you.legal[0];
  const led = G.effectiveSuit(s.trick[0].card, s.settings);
  const fol = hand.filter(c => G.effectiveSuit(c, s.settings) === led && s.you.legal.includes(c.id));
  if (fol.length) return fol[0].id;
  return s.you.legal[0];
}

// Drives the given human clients (bots drive themselves server side)
// until the hand ends. Sends no nextHand, so handEnd persists.
async function driveToHandEnd(clients, bidValue = 3) {
  const t0 = Date.now();
  while (Date.now() - t0 < 180000) {
    let done = false;
    for (const c of clients) {
      const s = c.state;
      if (!s) continue;
      if (s.phase === 'handEnd' || s.phase === 'gameOver') { done = true; break; }
      if (s.phase === 'bidding' && s.bidTurn === s.you.seat && !s.you.bid) c.send({ type: 'bid', bidKind: 'num', bidValue });
      else if (s.phase === 'kitty' && s.kittyWinnerIdx === s.you.seat) c.send({ type: 'kittyDiscard', cardIds: s.you.hand.slice(0, 4).map(x => x.id) });
      else if (s.phase === 'playing' && s.currentTurn === s.you.seat && s.you.legal.length) c.send({ type: 'playCard', cardId: followCard(c) });
    }
    if (done) return;
    await sleep(90);
  }
  throw new Error('driveToHandEnd timeout');
}

// The 10 on the first hand rule can legitimately end a game at hand 1
// (a team takes 10 or more books). Games that need a full run restart
// after such a blowout: the host sends playAgain, then startGame from
// the lobby. Settings survive playAgain, so the room keeps its rules.
function makeTenRestarter(client, max = 3) {
  const st = { count: 0, stage: 'idle' };
  return s => {
    if (s.phase === 'gameOver' && s.gameOverReason === 'tenOnFirst' && s.handNumber === 1 && s.isHost && st.count < max && st.stage === 'idle') {
      st.stage = 'again'; st.count++;
      setTimeout(() => client.send({ type: 'playAgain' }), 150);
    } else if (s.phase === 'lobby' && st.stage === 'again') {
      st.stage = 'idle';
      setTimeout(() => client.send({ type: 'startGame' }), 150);
    }
  };
}

// Career stats oracle: derives the expected record for one client
// purely from its public state stream (final hand records and game
// over edges), so the stats tests compare the server's you.stats
// against an independent count. Raw per seat tricks never change on a
// re-score, each (epoch, handNumber) hand is recorded once with its
// latest flags, and an epoch turns over whenever a fresh game starts
// (a lobby pass or hand numbers restarting), restart blowouts included.
function careerFromInbox(client) {
  let epoch = 0, lastPhase = null, lastHandNo = 0, games = 0, wins = 0;
  const hands = new Map();
  for (const m of client.inbox) {
    if (m.type !== 'state') continue;
    const s = m;
    if (s.phase === 'lobby' && lastPhase && lastPhase !== 'lobby') epoch++;
    if (typeof s.handNumber === 'number' && s.handNumber < lastHandNo) epoch++;
    if (typeof s.handNumber === 'number' && s.handNumber > lastHandNo) lastHandNo = s.handNumber;
    if ((s.phase === 'handEnd' || s.phase === 'gameOver') && s.lastHand) {
      hands.set(epoch + ':' + s.lastHand.handNumber, {
        tricks: s.lastHand.tricks.slice(), seat: s.you.seat,
        boston: s.lastHand.bostonTeam === s.you.team, ten: s.lastHand.tenOnFirstTeam === s.you.team,
      });
    }
    if (s.phase === 'gameOver' && lastPhase !== 'gameOver') { games++; if (s.winnerTeam === s.you.team) wins++; }
    lastPhase = s.phase;
  }
  let books = 0, bostons = 0, tens = 0;
  for (const h of hands.values()) { books += h.tricks[h.seat] || 0; if (h.boston) bostons++; if (h.ten) tens++; }
  return { books, hands: hands.size, games, wins, bostons, tens };
}

// After a hand ends, make it final (the host deals the next hand, which
// is what settles career stats) unless the hand already ended the game.
async function finalizeAndRead(client, hostClient) {
  const s = client.state;
  if (s && s.phase === 'handEnd') {
    hostClient.send({ type: 'nextHand' });
    await client.waitFor(x => x.handNumber === (s.lastHand ? s.lastHand.handNumber : 0) + 1 || x.phase === 'gameOver', 'next hand dealt, stats settled');
  }
  await sleep(250);
  return client.state.you.stats;
}

// Card steering for scripted hands: try to take the trick, or duck it.
function winCard(client) {
  const s = client.state;
  const plays = s.trick.map(t => ({ playerIdx: t.seat, card: t.card }));
  return BOTS.chooseCard('steady', s.you.hand, plays, s.settings, s.spadesBroken, s.you.seat, () => 0.5);
}
function duckCard(client) {
  const s = client.state;
  const cost = c => (G.isTrump(c, s.settings) ? 100 + G.trumpPower(c, s.settings) : c.rank);
  const legal = s.you.hand.filter(c => s.you.legal.includes(c.id)).sort((a, b) => cost(a) - cost(b));
  const plays = s.trick.map(t => ({ playerIdx: t.seat, card: t.card }));
  // Shed the highest card that still loses the trick right now: the high
  // cards are the ones that get forced into winning later. When every
  // card wins (a forced take, or when leading), shed the cheapest.
  for (let i = legal.length - 1; i >= 0; i--) {
    const trial = plays.concat([{ playerIdx: s.you.seat, card: legal[i] }]);
    if (G.trickWinner(trial, s.settings) !== trial.length - 1) return legal[i].id;
  }
  return legal[0].id;
}

async function main() {
  unitTests();

  // Player records run against a throwaway file so counts start at
  // zero on every run and the app folder stays clean.
  const STATS_TMP = path.join(__dirname, 'stats-test-' + process.pid + '.json');
  try { fs.unlinkSync(STATS_TMP); } catch {}
  const serverEnv = { ...process.env, PORT: String(PORT), BOT_DELAY_MIN_MS: '15', BOT_DELAY_MAX_MS: '45', TRICK_PAUSE_MS: '50', STATS_FILE: STATS_TMP };
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  await new Promise(res => server.stdout.on('data', d => { if (String(d).includes('listening')) res(); }));
  console.log('\nserver up on port ' + PORT);

  const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
  check('health endpoint answers', health.ok === true, health);
  // The classic home lives at /classic since Dec 26 2026; the root
  // redirects to the table, so the home page checks read it here.
  const homeHtml = await (await fetch(`http://127.0.0.1:${PORT}/classic`)).text();
  check('home page loads and names the game', homeHtml.includes('2 and a Possible') && homeHtml.includes('How to Play'), homeHtml.length);
  check('home page carries the First Hand Bids Itself toggle and How to Play section', (homeHtml.match(/First Hand Bids Itself/g) || []).length >= 2 && homeHtml.includes('id="rule-firsthand"'), (homeHtml.match(/First Hand Bids Itself/g) || []).length);
  check('home page carries the Blind Bids toggle and the team bid wording', homeHtml.includes('id="rule-blind"') && homeHtml.includes('A blind bid is a team bid'), homeHtml.length);
  check('home page carries the Game Format picker with 250, 350, 500, 750 and Best of 7', homeHtml.includes('id="format-select"') && homeHtml.includes('value="250"') && homeHtml.includes('value="350"') && homeHtml.includes('value="500"') && homeHtml.includes('value="750"') && homeHtml.includes('value="bestOf7"'), homeHtml.length);
  check('the old Quick Game toggle is gone from the lobby', !homeHtml.includes('id="rule-quick"'), homeHtml.length);
  check('How to Play covers the Boston, the 10 on the first hand rule, and Best of 7 rounds', homeHtml.includes('Boston') && homeHtml.includes('10 on the first hand') && homeHtml.includes('win 4 rounds'), homeHtml.length);
  check('home page carries the celebration overlays and the demo preview hooks', homeHtml.includes('id="celebration"') && homeHtml.includes('id="callout"') && homeHtml.includes("get('demo')") && homeHtml.includes('CUT!'), homeHtml.length);
  check('home page carries the chat drawer, pill, and reaction palette', homeHtml.includes('id="chat-drawer"') && homeHtml.includes('id="chat-pill"') && homeHtml.includes('id="reaction-row"') && homeHtml.includes('No table talk'), homeHtml.length);
  check('home page carries the Renege Call Outs toggle and panel', homeHtml.includes('id="rule-renege"') && homeHtml.includes('id="callout-panel"') && homeHtml.includes('id="btn-callout"'), homeHtml.length);
  check('home page carries the three way Kitty selector (Off, High Bidder, Dealer\u2019s)', homeHtml.includes('id="rule-kitty"') && homeHtml.includes('value="off"') && homeHtml.includes('value="highbidder"') && homeHtml.includes('value="dealer"') && homeHtml.includes("Kitty: Dealer's (2 cards)") && homeHtml.includes("Kitty: High Bidder (4 cards)"), homeHtml.length);
  check('How to Play describes both kitty modes and the blind skip rule', homeHtml.includes("Dealer's:</b>") && homeHtml.includes('the trade is skipped that hand') && homeHtml.includes('full 54'), homeHtml.length);
  check('home page carries the My Tables bar, the your turn badge, and the 5 table cap copy', homeHtml.includes('id="tables-bar"') && homeHtml.includes('YOUR TURN') && homeHtml.includes('You are at 5 tables. Leave one to join another.') && homeHtml.includes('tap-tables') && homeHtml.includes('MAX_TABLES = 5'), homeHtml.length);
  check('How to Play documents multi table play', homeHtml.includes('More than one table: My Tables') && homeHtml.includes('up to 5 tables at once'), homeHtml.length);
  check('home page carries the My Record panel, its open buttons, and the device player ID plumbing', homeHtml.includes('id="record-panel"') && homeHtml.includes('id="btn-record"') && homeHtml.includes('id="btn-record-lobby"') && homeHtml.includes('id="btn-record-game"') && homeHtml.includes('tap-player-id') && homeHtml.includes('you.stats') && homeHtml.includes('My Record'), homeHtml.length);

  // ============ CLIENT: multi table pure helpers, extracted from the page ============
  console.log('\nCLIENT - multi table pure helpers (extracted from the served page)');
  const helperMatch = homeHtml.match(/\/\/ ---- multi-table pure helpers \(testable\) ----([\s\S]*?)\/\/ ---- end multi-table pure helpers ----/);
  check('the multi table helper block ships in the client', !!helperMatch);
  if (helperMatch) {
    const H = new Function(helperMatch[1] + '\nreturn { MAX_TABLES, isMyTurn, canAddTable, upsertSavedTable, removeSavedTable, migrateSavedTables, tableStatusText };')();
    check('the table cap is 5: four tables can add, five cannot', H.MAX_TABLES === 5 && H.canAddTable(0) === true && H.canAddTable(4) === true && H.canAddTable(5) === false);
    const youAt = (seat, extra) => Object.assign({ seat, team: seat % 2, bid: null, blindDecision: 'none' }, extra || {});
    check('your turn badge: your bid turn counts', H.isMyTurn({ phase: 'bidding', bidTurn: 2, you: youAt(2) }) === true);
    check('your turn badge: another seat bidding does not count', H.isMyTurn({ phase: 'bidding', bidTurn: 1, you: youAt(2) }) === false);
    check('your turn badge: a bid already placed does not count', H.isMyTurn({ phase: 'bidding', bidTurn: 2, you: youAt(2, { bid: { kind: 'num', value: 3 } }) }) === false);
    check('your turn badge: the kitty seat counts', H.isMyTurn({ phase: 'kitty', kittyWinnerIdx: 3, you: youAt(3) }) === true && H.isMyTurn({ phase: 'kitty', kittyWinnerIdx: 1, you: youAt(3) }) === false);
    check('your turn badge: your play counts', H.isMyTurn({ phase: 'playing', currentTurn: 0, you: youAt(0) }) === true && H.isMyTurn({ phase: 'playing', currentTurn: 1, you: youAt(0) }) === false);
    check('your turn badge: a pending blind call counts', H.isMyTurn({ phase: 'blind', you: youAt(1, { blindDecision: 'pending' }) }) === true && H.isMyTurn({ phase: 'blind', you: youAt(1, { blindDecision: 'look' }) }) === false);
    check('your turn badge: lobby, hand end, and no state never count', H.isMyTurn({ phase: 'lobby', you: youAt(0) }) === false && H.isMyTurn({ phase: 'handEnd', you: youAt(0) }) === false && H.isMyTurn(null) === false && H.isMyTurn({ phase: 'playing', currentTurn: 0 }) === false);
    let saved = [];
    saved = H.upsertSavedTable(saved, { code: 'AAAA', token: 't1', name: 'Pat' });
    saved = H.upsertSavedTable(saved, { code: 'BBBB', token: 't2', name: 'Pat' });
    check('saved list: one entry per room', saved.length === 2 && saved[0].code === 'AAAA' && saved[1].code === 'BBBB', saved);
    saved = H.upsertSavedTable(saved, { code: 'AAAA', token: 't1new', name: 'Pat' });
    check('saved list: rejoining a room refreshes its token instead of duplicating it', saved.length === 2 && saved.find(e => e.code === 'AAAA').token === 't1new', saved);
    saved = H.removeSavedTable(saved, 'AAAA');
    check('saved list: leaving a room removes its entry', saved.length === 1 && saved[0].code === 'BBBB', saved);
    let big = [];
    for (const cd of ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE', 'FFFF']) big = H.upsertSavedTable(big, { code: cd, token: 't', name: 'Pat' });
    check('saved list: the stored list itself is capped at 5 tables', big.length === 5 && !big.some(e => e.code === 'AAAA') && big.some(e => e.code === 'FFFF'), big.map(e => e.code));
    const mig = H.migrateSavedTables(null, 'CCCC', 'tokC', 'Pat');
    check('migration: the legacy single seat becomes a one table list', mig.length === 1 && mig[0].code === 'CCCC' && mig[0].token === 'tokC' && mig[0].name === 'Pat', mig);
    const mig2 = H.migrateSavedTables([{ code: 'CCCC', token: 'newer', name: 'Pat' }], 'CCCC', 'tokC', 'Pat');
    check('migration: a room already in the list is never duplicated by the legacy pair', mig2.length === 1 && mig2[0].token === 'newer', mig2);
    const mig3 = H.migrateSavedTables([{ code: 'DDDD' }, { code: 'EEEE', token: 't', name: 'P' }, null], null, null, 'P');
    check('migration: saved entries without a token are dropped', mig3.length === 1 && mig3[0].code === 'EEEE', mig3);
    const mig4 = H.migrateSavedTables([], 'GGGG', null, 'Pat');
    check('migration: a legacy code without its token migrates nothing', mig4.length === 0, mig4);
    check('chip status: phases read short and the hand reads the hand number', H.tableStatusText(null) === 'Connecting' && H.tableStatusText({ phase: 'lobby' }) === 'Lobby' && H.tableStatusText({ phase: 'bidding', bidTurn: 0, you: youAt(1) }) === 'Bidding' && H.tableStatusText({ phase: 'bidding', bidTurn: 1, you: youAt(1) }) === 'Your bid' && H.tableStatusText({ phase: 'playing', currentTurn: 3, handNumber: 2, you: youAt(1) }) === 'Hand 2', H.tableStatusText({ phase: 'playing', currentTurn: 3, handNumber: 2, you: youAt(1) }));
    check('chip status: hand end shows your score first, game over reads Won or Lost', H.tableStatusText({ phase: 'handEnd', handNumber: 2, scores: [120, 85], you: youAt(1) }) === 'Hand 2: 85 to 120' && H.tableStatusText({ phase: 'gameOver', winnerTeam: 0, you: youAt(2) }) === 'Won' && H.tableStatusText({ phase: 'gameOver', winnerTeam: 0, you: youAt(1) }) === 'Lost');
  }

  try {
    // ============ GAME A: 4 humans, Nil and Possible, one full hand ============
    console.log('\nGAME A - standard rules, scripted bids, one full hand');
    const A = new Client('Alpha'), B = new Client('Bravo'), C = new Client('Charlie'), D = new Client('Delta');
    for (const c of [A, B, C, D]) await c.connect();
    A.send({ type: 'create', name: 'Alpha' });
    const joinedA = await A.waitMsg(m => m.type === 'joined', 'host joined');
    const code = joinedA.code;
    check('room code is 4 letters', /^[A-Z]{4}$/.test(code), code);
    for (const c of [B, C, D]) { c.send({ type: 'join', code, name: c.name }); await c.waitMsg(m => m.type === 'joined', c.name + ' joined'); }
    await A.waitFor(s => s.phase === 'lobby' && s.players.length === 4, 'lobby of 4');
    check('lobby seats 4 players', A.state.players.length === 4);
    check('partners sit across: seats 0 and 2 share a team', A.state.players[0].team === A.state.players[2].team && A.state.players[1].team === A.state.players[3].team && A.state.players[0].team !== A.state.players[1].team);

    B.send({ type: 'playCard', cardId: 'S14' });
    await sleep(250);
    check('playing a card in the lobby is refused', B.errors.some(e => e.includes('No trick in play')), B.errors);

    const bidPlan = {
      Alpha: { type: 'bid', bidKind: 'nil' },
      Bravo: { type: 'bid', bidKind: 'possible' },
      Charlie: { type: 'bid', bidKind: 'num', bidValue: 4 },
      Delta: { type: 'bid', bidKind: 'num', bidValue: 3 },
    };
    const stops = [A, B, C, D].map(c => autoplay(c, { bid: () => bidPlan[c.name] }));
    A.send({ type: 'startGame' });
    await A.waitFor(s => s.phase === 'bidding', 'bidding opens');
    check('each player is dealt 13 cards', [A, B, C, D].every(c => c.state.you.hand.length === 13), [A, B, C, D].map(c => c.state.you.hand.length));
    const allIds = [A, B, C, D].flatMap(c => c.state.you.hand.map(x => x.id));
    check('the deal is 52 unique cards', allIds.length === 52 && new Set(allIds).size === 52);

    await A.waitFor(s => s.phase === 'handEnd' || s.phase === 'gameOver', 'hand A completes', 180000);
    for (const stop of stops) stop();
    const lh = A.state.lastHand;
    check('hand A played all 13 tricks', lh.tricks.reduce((a, b) => a + b, 0) === 13, lh.tricks);
    check('hand A recorded a Nil bid', lh.bids.includes('Nil'), lh.bids);
    check('hand A recorded a 2 and a Possible bid', lh.bids.includes('2 and a Possible'), lh.bids);
    let mathOk = true;
    for (const res of lh.results) {
      const bids = res.seats.map(seat => {
        const lbl = lh.bids[seat];
        if (lbl === 'Nil') return nil;
        if (lbl === '2 and a Possible') return possible;
        return num(parseInt(lbl, 10));
      });
      const expect = G.scoreTeam(bids, res.seats.map(seat => lh.tricks[seat]), 0);
      if (expect.total !== res.total || expect.teamBid !== res.teamBid) mathOk = false;
    }
    check('hand A server scoring matches the scoring function exactly', mathOk, lh.results.map(r => r.total));
    check('hand A result carries the Boston and 10 on first flags', 'bostonTeam' in lh && 'tenOnFirstTeam' in lh && 'roundWinner' in lh, Object.keys(lh));
    check('completed tricks broadcast a cut flag the client animations read', A.inbox.some(m => m.type === 'state' && m.lastTrick && typeof m.lastTrick.cut === 'boolean'), A.inbox.length);
    check('hand A standings match the hand result scores', JSON.stringify(A.state.scores) === JSON.stringify(lh.scores), A.state.scores);
    for (const c of [A, B, C, D]) c.close();

    // ============ GAME B: JJDD + Kitty, solo host plus bots, full game ============
    console.log('\nGAME B - JJDD and Kitty on, points target 250, bots fill the table');
    const H = new Client('Host');
    await H.connect();
    H.send({ type: 'create', name: 'Host' });
    const joinedH = await H.waitMsg(m => m.type === 'joined', 'host B joined');
    H.send({ type: 'setSettings', settings: { jjdd: true, kitty: true, targetScore: 250 } });
    await H.waitFor(s => s.settings.jjdd === true && s.settings.kitty === 'highbidder' && s.settings.targetScore === 250, 'house rules set');
    check('host can activate JJDD, Kitty, and the 250 points target (legacy boolean true maps to High Bidder mode)', H.state.settings.jjdd && H.state.settings.kitty === 'highbidder' && H.state.settings.targetScore === 250, H.state.settings);
    H.send({ type: 'addBot' });
    await H.waitFor(s => s.players.length === 2 && s.players.some(p => p.isBot), 'one bot seated');
    check('host can seat a bot in the lobby', H.state.players.filter(p => p.isBot).length === 1);

    const seen = { kitty: false, kitty16: false, hands12: false, hands: new Set() };
    const tenRestartB = makeTenRestarter(H);
    const stopH = autoplay(H, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      onPhase: s => {
        tenRestartB(s);
        if (s.phase === 'kitty') {
          seen.kitty = true;
          if (s.players.some(p => p.cardCount === 16)) seen.kitty16 = true;
        }
        if (s.phase === 'playing' && s.players.every(p => p.cardCount <= 12)) seen.hands12 = true;
        if (s.lastHand) seen.hands.add(s.lastHand.handNumber);
      },
    });
    H.send({ type: 'startGame' });
    await H.waitFor(s => s.phase === 'bidding' && s.players.length === 4, 'bots fill the table at start');
    check('start fills empty seats with bots (4 players, 3 bots)', H.state.players.length === 4 && H.state.players.filter(p => p.isBot).length === 3, H.state.players.map(p => p.isBot));
    check('kitty deal gives 12 cards each', H.state.you.hand.length === 12, H.state.you.hand.length);

    await H.waitFor(s => s.phase === 'gameOver' && s.gameOverReason !== 'tenOnFirst', 'game B plays to a winner', 420000);
    stopH();
    // The kitty phase can be shorter than the autoplay sampling tick when a
    // bot works it, so also read it from the full broadcast history.
    for (const m of H.inbox) {
      if (m.type !== 'state') continue;
      if (m.phase === 'kitty') {
        seen.kitty = true;
        if (m.players.some(p => p.cardCount === 16)) seen.kitty16 = true;
      }
    }
    check('kitty phase happened', seen.kitty === true);
    check('kitty winner held 16 cards during the exchange', seen.kitty16 === true);
    check('hands settled to 12 cards for play', seen.hands12 === true);
    check('game B completed more than one hand', seen.hands.size >= 2, [...seen.hands]);
    check('game B kitty hands played 12 tricks', H.state.lastHand.tricks.reduce((a, b) => a + b, 0) === 12, H.state.lastHand.tricks);
    check('game B has a winning team', H.state.winnerTeam === 0 || H.state.winnerTeam === 1, H.state.winnerTeam);
    check('winning team reached the 250 target', H.state.scores[H.state.winnerTeam] >= 250 && H.state.scores[H.state.winnerTeam] > H.state.scores[1 - H.state.winnerTeam], H.state.scores);
    check('game B ended for the target reason', H.state.gameOverReason === 'target', H.state.gameOverReason);
    H.close();

    // ============ GAME C: rejoin ============
    console.log('\nGAME C - rejoin by token');
    const R1 = new Client('Reba'), R2 = new Client('Reggie');
    await R1.connect(); await R2.connect();
    R1.send({ type: 'create', name: 'Reba' });
    const joinedR = await R1.waitMsg(m => m.type === 'joined', 'host C joined');
    R2.send({ type: 'join', code: joinedR.code, name: 'Reggie' });
    const joinedR2 = await R2.waitMsg(m => m.type === 'joined', 'guest C joined');
    const token = joinedR2.token;
    R2.close();
    await sleep(300);
    const R2b = new Client('Reggie');
    await R2b.connect();
    R2b.send({ type: 'join', code: joinedR.code, name: 'Reggie', token });
    const rejoined = await R2b.waitMsg(m => m.type === 'joined', 'guest rejoined');
    check('rejoin with token reclaims the seat', rejoined.rejoined === true && rejoined.playerId === joinedR2.playerId, rejoined);
    await R1.waitFor(s => s.players.length === 2 && s.players.every(p => p.connected), 'room back to 2 connected');
    check('room still holds exactly the 2 original seats', R1.state.players.length === 2);
    R1.close(); R2b.close();

    // ============ GAME D: First Hand Bids Itself on, no kitty, hands 1 and 2 ============
    console.log('\nGAME D - First Hand Bids Itself on, hand 1 skips bidding, hand 2 bids');
    const S1 = new Client('Solo');
    await S1.connect();
    S1.send({ type: 'create', name: 'Solo' });
    await S1.waitMsg(m => m.type === 'joined', 'host D joined');
    await S1.waitFor(s => s.phase === 'lobby', 'game D lobby');
    check('First Hand Bids Itself defaults OFF in a new room', S1.state.settings.firstHandBidsItself === false, S1.state.settings);
    S1.send({ type: 'setSettings', settings: { firstHandBidsItself: true } });
    await S1.waitFor(s => s.settings.firstHandBidsItself === true, 'first hand rule set');
    check('toggle appears in settings once the host activates it', S1.state.settings.firstHandBidsItself === true, S1.state.settings);

    const seenD = { hand1Bidding: false, hand2Bidding: false, hand1Result: null };
    const tenRestartD = makeTenRestarter(S1);
    const stopD = autoplay(S1, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      onPhase: s => {
        tenRestartD(s);
        if (s.handNumber === 1 && s.phase === 'bidding') seenD.hand1Bidding = true;
        if (s.handNumber === 2 && s.phase === 'bidding') seenD.hand2Bidding = true;
        if (s.lastHand && s.lastHand.handNumber === 1) seenD.hand1Result = s.lastHand;
      },
    });
    S1.send({ type: 'startGame' });
    await S1.waitFor(s => s.phase === 'playing' && s.handNumber === 1, 'hand 1 goes straight to play', 30000);
    check('hand 1 opens in play, marked as a bids itself hand', S1.state.phase === 'playing' && S1.state.selfBidHand === true && S1.state.bidTurn === null, { phase: S1.state.phase, selfBidHand: S1.state.selfBidHand, bidTurn: S1.state.bidTurn });
    check('hand 1 shows no bids placed by anyone', S1.state.players.every(p => p.bid === null), S1.state.players.map(p => p.bid));

    // A hand 1 blowout (10 or more books for one team) ends the game by
    // the 10 on the first hand rule; the restarter replays hand 1 until
    // one completes without a blowout, so hand 2 can be observed.
    await until(() => seenD.hand2Bidding === true, 'hand 2 bidding phase observed', 240000);
    const lhD = seenD.hand1Result;
    check('hand 1 never entered a bidding phase', seenD.hand1Bidding === false);
    check('hand 1 result is flagged self bid with no Nil or Possible bids', lhD.selfBid === true && lhD.bids.every(b => b === 'Bids itself'), lhD.bids);
    check('hand 1 played all 13 tricks', lhD.tricks.reduce((a, b) => a + b, 0) === 13, lhD.tricks);
    check('hand 1: every team bid equals its books and scores exactly 10 per book, no set',
      lhD.results.every(res => res.teamBid === res.teamTricks && res.total === 10 * res.teamTricks && res.set === false && res.bagsEarned === 0), lhD.results);
    check('hand 1 scores on the board equal 10 per book per team',
      lhD.scores.every((v, i) => v === lhD.results[i].total), lhD.scores);

    check('hand 2 bids normally (a bidding phase runs on hand 2)', seenD.hand2Bidding === true);
    await S1.waitFor(s => s.lastHand && s.lastHand.handNumber === 2 && (s.phase === 'handEnd' || s.phase === 'gameOver'), 'hand 2 scored', 180000);
    stopD();
    check('hand 2 result is a normal bid hand, not self bid', S1.state.lastHand.selfBid === false && S1.state.lastHand.bids.every(b => b !== 'Bids itself'), S1.state.lastHand.bids);
    S1.close();

    // ============ GAME E: rule OFF leaves hand 1 bidding unchanged ============
    console.log('\nGAME E - First Hand Bids Itself off, hand 1 bids as usual');
    const O1 = new Client('Offie');
    await O1.connect();
    O1.send({ type: 'create', name: 'Offie' });
    await O1.waitMsg(m => m.type === 'joined', 'host E joined');
    const stopE = autoplay(O1, { bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }) });
    O1.send({ type: 'startGame' });
    await O1.waitFor(s => s.handNumber === 1 && (s.phase === 'bidding' || s.phase === 'playing'), 'game E hand 1 under way');
    check('rule OFF: hand 1 is not a self bid hand', O1.state.selfBidHand === false, O1.state.selfBidHand);
    // The autoplay host bids on sight, so catch the bidding phase through the bid record:
    await O1.waitFor(s => s.players.some(p => p.bid !== null) || s.phase === 'playing', 'a bid lands on hand 1 with the rule off');
    check('rule OFF: bids are placed on hand 1 as before', O1.state.players.some(p => p.bid !== null), O1.state.players.map(p => p.bid));
    stopE();
    O1.close();

    // ============ GAME F: First Hand Bids Itself + Kitty, dealer works hand 1 kitty ============
    console.log('\nGAME F - First Hand Bids Itself plus Kitty on, dealer kitty on hand 1');
    const K1 = new Client('Kit');
    await K1.connect();
    K1.send({ type: 'create', name: 'Kit' });
    await K1.waitMsg(m => m.type === 'joined', 'host F joined');
    K1.send({ type: 'setSettings', settings: { firstHandBidsItself: true, kitty: true } });
    await K1.waitFor(s => s.settings.firstHandBidsItself === true && s.settings.kitty === 'highbidder', 'game F rules set');
    check('host can activate First Hand Bids Itself together with the Kitty', K1.state.settings.firstHandBidsItself && K1.state.settings.kitty === 'highbidder', K1.state.settings);

    const seenF = { kittySeat: null, dealerSeat: null, dealerHand: null, selfBidKitty: null, hand1Result: null, hand2Bidding: false, hand1Bidding: false };
    const tenRestartF = makeTenRestarter(K1);
    const stopF = autoplay(K1, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      onPhase: s => {
        tenRestartF(s);
        if (s.handNumber === 1 && s.phase === 'bidding') seenF.hand1Bidding = true;
        if (s.handNumber === 1 && s.phase === 'kitty') {
          seenF.kittySeat = s.kittyWinnerIdx; seenF.dealerSeat = s.dealerIdx; seenF.selfBidKitty = s.selfBidHand;
          if (s.kittyWinnerIdx === s.you.seat) seenF.dealerHand = s.you.hand.length;
        }
        if (s.lastHand && s.lastHand.handNumber === 1) seenF.hand1Result = s.lastHand;
        if (s.handNumber === 2 && s.phase === 'bidding') seenF.hand2Bidding = true;
      },
    });
    K1.send({ type: 'startGame' });
    await K1.waitFor(s => seenF.kittySeat !== null || (s.handNumber === 1 && (s.phase === 'kitty' || s.phase === 'playing')), 'hand 1 opens with the kitty exchange', 30000);
    check('kitty game hand 1 goes to the kitty phase with no bidding first', seenF.kittySeat !== null && seenF.hand1Bidding === false && seenF.selfBidKitty === true, { kittySeat: seenF.kittySeat, selfBidKitty: seenF.selfBidKitty });
    check('hand 1 kitty sits with the dealer (seat 0 on hand 1)', seenF.kittySeat === seenF.dealerSeat && seenF.dealerSeat === 0, { kittySeat: seenF.kittySeat, dealerSeat: seenF.dealerSeat });
    check('dealer holds 16 cards for the exchange', seenF.dealerHand === 16, seenF.dealerHand);

    await K1.waitFor(s => !!seenF.hand1Result, 'kitty hand 1 scored', 180000);
    const lhF = seenF.hand1Result;
    check('kitty hand 1 completed as a self bid hand', lhF.selfBid === true && lhF.results.every(res => res.teamBid === res.teamTricks && res.total === 10 * res.teamTricks && res.set === false), lhF.results);
    check('kitty hand 1 played 12 tricks', lhF.tricks.reduce((a, b) => a + b, 0) === 12, lhF.tricks);
    // If hand 1 was a blowout, the 10 on the first hand rule ended the
    // game and the restarter replays hand 1; allow time for that.
    await until(() => seenF.hand2Bidding === true, 'game F hand 2 bidding phase observed', 240000);
    check('game continues: hand 2 starts and bids normally', seenF.hand2Bidding === true, { handNumber: K1.state.handNumber, phase: K1.state.phase });
    stopF();
    K1.close();

    // ============ GAME G: Blind Bids, scripted eligible hand ============
    console.log('\nGAME G - Blind Bids on, build a 100 point gap, then a scripted blind hand');
    const GA = new Client('Alpha'), GB = new Client('Bravo'), GC = new Client('Charlie'), GD = new Client('Delta');
    for (const c of [GA, GB, GC, GD]) await c.connect();
    GA.send({ type: 'create', name: 'Alpha', playerId: 'test-blind-0001' });
    const joinedG = await GA.waitMsg(m => m.type === 'joined', 'host G joined');
    for (const c of [GB, GC, GD]) { c.send({ type: 'join', code: joinedG.code, name: c.name }); await c.waitMsg(m => m.type === 'joined', c.name + ' G joined'); }
    GA.send({ type: 'setSettings', settings: { blindBids: true } });
    await GA.waitFor(s => s.settings.blindBids === true, 'blind bids rule set');
    check('Blind Bids toggle appears in settings once the host activates it', GA.state.settings.blindBids === true, GA.state.settings);
    GA.send({ type: 'startGame' });
    await GA.waitFor(s => s.phase === 'bidding' && s.handNumber === 1, 'game G hand 1 bidding');
    check('level scores: no blind window and nobody is blind eligible', GA.state.blindEligible[0] === false && GA.state.blindEligible[1] === false, GA.state.blindEligible);
    GA.send({ type: 'blindDeclare', value: 7 });
    await sleep(300);
    check('a team down by less than 100 cannot declare blind', GA.errors.some(e => e.includes('Blind bids are only called')), GA.errors);

    // Build the gap: team 0 bids Nil and Nil, team 1 bids 1 and 1. Card
    // play is balanced (one winner, one ducker per team) so hand 1 does
    // not blow out, while the Nil bids sink team 0 hand over hand until
    // it trails by 100 or more and the blind window opens. On the blind
    // hand, team 0 plays to win and team 1 ducks.
    const bidPlanG = { Alpha: { type: 'bid', bidKind: 'nil' }, Charlie: { type: 'bid', bidKind: 'nil' }, Bravo: { type: 'bid', bidKind: 'num', bidValue: 1 }, Delta: { type: 'bid', bidKind: 'num', bidValue: 1 } };
    let gRestartOn = true;
    const tenRestartG0 = makeTenRestarter(GA);
    const tenRestartG = s => { if (gRestartOn) tenRestartG0(s); };
    const stopsG = [GA, GB, GC, GD].map(c => autoplay(c, {
      bid: () => bidPlanG[c.name],
      blind: () => null, // the blind hand is driven manually below
      onPhase: c === GA ? tenRestartG : undefined,
      card: () => {
        const s = c.state;
        if (s.teamBlind && s.teamBlind[0]) return s.you.team === 0 ? winCard(c) : duckCard(c);
        // Gap building: one win-trying and one ducking player per team
        // keeps hand 1 book splits balanced (a 10 book blowout on hand
        // 1 would end the game by the 10 on the first hand rule), while
        // the double Nil bids still sink team 0 by up to 200 a hand.
        return (s.you.seat === 0 || s.you.seat === 1) ? winCard(c) : duckCard(c);
      },
    }));
    // A set blind hand drops the team further back, so the blind window
    // opens again on the next hand. Play blind attempts (steered: team 0
    // plays to win, team 1 ducks) until one is made, verifying the team
    // bid formula against an independent recomputation on every attempt.
    let madeBlind = false, blindAttempts = 0, lastBlindHand = 0, madeInfo = null;
    while (!madeBlind && blindAttempts < 4) {
      blindAttempts++;
      await GA.waitFor(s => s.phase === 'blind' && s.handNumber > lastBlindHand, 'blind window opens, attempt ' + blindAttempts, 420000);
      gRestartOn = false; // past hand 1 in this game; the blowout restarter has done its job
      const blindHandNo = GA.state.handNumber;
      lastBlindHand = blindHandNo;
      const bagsBeforeG = GA.state.bags.slice();
      const scoresBeforeG = GA.state.scores.slice();
      if (blindAttempts === 1) {
        check('blind window opens only once a team trails by 100 or more', GA.state.blindEligible[0] === true && GA.state.blindEligible[1] === false && scoresBeforeG[1] - scoresBeforeG[0] >= 100, { eligible: GA.state.blindEligible, scores: scoresBeforeG });
        check('eligible players have not seen their cards yet', GA.state.you.hand.length === 0 && GA.state.you.blindDecision === 'pending' && GB.state.you.hand.length === 13, { alphaHand: GA.state.you.hand.length, bravoHand: GB.state.you.hand.length });
        GB.send({ type: 'blindDeclare', value: 7 });
        await sleep(300);
        check('a player on the leading team cannot declare blind', GB.errors.some(e => e.includes('Blind is not open')), GB.errors);
        GC.send({ type: 'blindLook' });
        await sleep(300);
        check('looking reveals the cards and spends the blind chance', GC.state.you.blindDecision === 'look' && GC.state.you.hand.length === 13, { decision: GC.state.you.blindDecision, hand: GC.state.you.hand.length });
        GC.send({ type: 'blindDeclare', value: 7 });
        await sleep(300);
        check('blind cannot be declared after viewing cards', GC.errors.some(e => e.includes('already looked')), GC.errors);
        GA.send({ type: 'blindDeclare', value: 5 });
        await sleep(250);
        GA.send({ type: 'blindDeclare', value: 11 });
        await sleep(250);
        check('blind bids are held to the 6 to 10 range', GA.errors.filter(e => e.includes('6 to 10')).length === 2, GA.errors);
      }
      GA.send({ type: 'blindDeclare', value: 6 });
      await GA.waitFor(s => !!(s.teamBlind && s.teamBlind[0] && s.teamBlind[0].value === 6), 'blind 6 stands for team 0');
      if (blindAttempts === 1) {
        check('the blind call stands as a team bid from the declarer', GA.state.players[0].bid === 'Blind 6' && GA.state.teamBlind[0].declarerSeat === 0, GA.state.teamBlind);
        check('the partner is covered and adds no bid of their own', GA.state.players[2].bid === 'Blind (team)', GA.state.players[2].bid);
        // The remaining bids can complete inside one poll gap, so
        // accept any post window phase as proof bidding followed.
        await GA.waitFor(s => s.phase === 'bidding' || s.phase === 'playing' || s.phase === 'kitty' || s.phase === 'handEnd', 'normal bidding follows the blind window');
        const charlieErrsBefore = GC.errors.length;
        GC.send({ type: 'bid', bidKind: 'num', bidValue: 3 });
        await sleep(400);
        check('partner cannot add a bid after their team declared blind', GC.state.players[2].bid === 'Blind (team)' && GC.errors.length > charlieErrsBefore, { bid: GC.state.players[2].bid, errors: GC.errors });
      }
      await GA.waitFor(s => s.lastHand && s.lastHand.handNumber === blindHandNo && (s.phase === 'handEnd' || s.phase === 'gameOver'), 'blind hand scored, attempt ' + blindAttempts, 420000);
      const lhG = GA.state.lastHand;
      const resG = lhG.results[0];
      const tricksG = lhG.tricks[0] + lhG.tricks[2];
      let expectedG;
      if (tricksG >= 6) {
        const bagsE = tricksG - 6;
        const pen = (Math.floor((bagsBeforeG[0] + bagsE) / 10) - Math.floor(bagsBeforeG[0] / 10)) * 100;
        expectedG = 120 + bagsE - pen;
      } else expectedG = -60;
      check('blind attempt ' + blindAttempts + ': the blind number is the team total in the result', resG.teamBid === 6 && resG.blindValue === 6, resG);
      check('blind attempt ' + blindAttempts + ': server score matches the independent team bid recomputation', resG.total === expectedG && resG.blindAdj === (tricksG >= 6 ? 60 : 0), { total: resG.total, expected: expectedG, tricks: tricksG });
      if (tricksG >= 6) { madeBlind = true; madeInfo = { tricks: tricksG, declarerTricks: lhG.tricks[0], total: resG.total }; }
    }
    for (const stop of stopsG) stop();
    check('a steered blind team made its Blind 6 (double pay verified on the made hand)', madeBlind, { attempts: blindAttempts, madeInfo });
    // Career stats for the blind game: the declarer's record settles
    // when the made hand is finalized by the next deal.
    if (GA.state.phase === 'handEnd') {
      GA.send({ type: 'nextHand' });
      await GA.waitFor(s => s.handNumber === lastBlindHand + 1, 'blind game next hand dealt, stats settled');
      await sleep(250);
    }
    const statsG = GA.state.you.stats;
    const oracleG = careerFromInbox(GA);
    check('blind record: one called per declaration, exactly one made (the steered make)', !!statsG && statsG.blindsCalled === blindAttempts && statsG.blindsMade === 1, { stats: statsG, attempts: blindAttempts });
    check('blind record: hands and books match the independent count for the whole game', !!statsG && statsG.handsPlayed === oracleG.hands && statsG.booksWon === oracleG.books, { stats: statsG, oracle: oracleG });
    for (const c of [GA, GB, GC, GD]) c.close();

    // ============ GAME H: Blind Bids on, solo host plus bots, full game ============
    console.log('\nGAME H - Blind Bids on, points target 250, bots fill the table');
    const HB = new Client('HostB');
    await HB.connect();
    HB.send({ type: 'create', name: 'HostB' });
    await HB.waitMsg(m => m.type === 'joined', 'host H joined');
    HB.send({ type: 'setSettings', settings: { blindBids: true, targetScore: 250 } });
    await HB.waitFor(s => s.settings.blindBids === true && s.settings.targetScore === 250, 'game H rules set');
    check('host can activate Blind Bids with the 250 points target', HB.state.settings.blindBids && HB.state.settings.targetScore === 250, HB.state.settings);
    const tenRestartH = makeTenRestarter(HB);
    const stopHB = autoplay(HB, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      blind: () => ({ type: 'blindLook' }),
      onPhase: tenRestartH,
    });
    HB.send({ type: 'startGame' });
    await HB.waitFor(s => s.phase === 'gameOver' && s.gameOverReason !== 'tenOnFirst', 'game H plays to a winner', 420000);
    stopHB();
    const sawBlindPhase = HB.inbox.some(m => m.type === 'state' && (m.phase === 'blind' || (m.teamBlind && (m.teamBlind[0] || m.teamBlind[1]))));
    console.log('  INFO  blind window seen during game H: ' + sawBlindPhase);
    check('game H has a winning team', HB.state.winnerTeam === 0 || HB.state.winnerTeam === 1, HB.state.winnerTeam);
    check('game H winning team reached the 250 target', HB.state.scores[HB.state.winnerTeam] >= 250 && HB.state.scores[HB.state.winnerTeam] > HB.state.scores[1 - HB.state.winnerTeam], HB.state.scores);
    HB.close();

    // ============ GAME I: Game Format picker and a full Best of 7 bot game ============
    console.log('\nGAME I - Game Format picker, then a Best of 7 game with bots to 4 rounds');
    const F1 = new Client('Format');
    await F1.connect();
    F1.send({ type: 'create', name: 'Format' });
    await F1.waitMsg(m => m.type === 'joined', 'host I joined');
    await F1.waitFor(s => s.phase === 'lobby', 'game I lobby');
    check('new rooms default to the 500 points format', F1.state.settings.gameFormat === 'points' && F1.state.settings.targetScore === 500, F1.state.settings);
    F1.send({ type: 'setSettings', settings: { targetScore: 350 } });
    await F1.waitFor(s => s.settings.targetScore === 350, 'target 350 set');
    check('format picker accepts the 350 target', F1.state.settings.targetScore === 350, F1.state.settings);
    F1.send({ type: 'setSettings', settings: { targetScore: 750 } });
    await F1.waitFor(s => s.settings.targetScore === 750, 'target 750 set');
    check('format picker accepts the 750 target', F1.state.settings.targetScore === 750, F1.state.settings);
    F1.send({ type: 'setSettings', settings: { targetScore: 999 } });
    await sleep(250);
    check('an off menu target is refused (settings keep the last good value)', F1.state.settings.targetScore === 750, F1.state.settings);
    F1.send({ type: 'setSettings', settings: { gameFormat: 'bestOf7' } });
    await F1.waitFor(s => s.settings.gameFormat === 'bestOf7', 'best of 7 set');
    check('format picker accepts Best of 7', F1.state.settings.gameFormat === 'bestOf7' && JSON.stringify(F1.state.roundsWon) === '[0,0]', F1.state.settings);

    const seenI = { roundHands: new Set(), gameOverRounds: null, earlyOver: false };
    const tenRestartI = makeTenRestarter(F1);
    const stopI = autoplay(F1, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      onPhase: s => {
        tenRestartI(s);
        if (s.lastHand && 'roundWinner' in s.lastHand) seenI.roundHands.add(s.lastHand.handNumber);
        if (s.phase === 'gameOver' && s.gameOverReason === 'bestOf7') {
          seenI.gameOverRounds = s.roundsWon.slice();
          if (Math.max(s.roundsWon[0], s.roundsWon[1]) < 4) seenI.earlyOver = true;
        }
      },
    });
    F1.send({ type: 'startGame' });
    await F1.waitFor(s => s.phase === 'gameOver' && s.gameOverReason === 'bestOf7', 'game I plays to a Best of 7 winner', 420000);
    // Let the autoplay observer tick over the final state before
    // stopping it, so it records the last hand and the game over rounds.
    await until(() => seenI.gameOverRounds !== null, 'observer records the Best of 7 game over', 10000);
    stopI();
    check('Best of 7 game has a winning team', F1.state.winnerTeam === 0 || F1.state.winnerTeam === 1, F1.state.winnerTeam);
    check('Best of 7 ends at exactly 4 rounds won by the winner', F1.state.roundsWon[F1.state.winnerTeam] === 4 && F1.state.roundsWon[1 - F1.state.winnerTeam] < 4, F1.state.roundsWon);
    check('Best of 7 game never ended before a team reached 4 rounds', seenI.earlyOver === false && seenI.gameOverRounds !== null && Math.max(seenI.gameOverRounds[0], seenI.gameOverRounds[1]) === 4, seenI.gameOverRounds);
    check('Best of 7 ends for the bestOf7 reason, not the points target', F1.state.gameOverReason === 'bestOf7', F1.state.gameOverReason);
    check('every scored hand in the Best of 7 game carried a round result', seenI.roundHands.size >= 4, [...seenI.roundHands]);
    check('rounds won across both teams add up to the rounds awarded', F1.state.roundsWon[0] + F1.state.roundsWon[1] <= seenI.roundHands.size, { rounds: F1.state.roundsWon, hands: [...seenI.roundHands] });
    F1.close();

    // ============ GAME J: chat guards and reactions ============
    console.log('\nGAME J - chat open in the lobby, closed during play, reactions always on');
    const J1 = new Client('JayOne'), J2 = new Client('JayTwo');
    await J1.connect(); await J2.connect();
    J1.send({ type: 'create', name: 'JayOne' });
    const joinedJ = await J1.waitMsg(m => m.type === 'joined', 'host J joined');
    J2.send({ type: 'join', code: joinedJ.code, name: 'JayTwo' });
    await J2.waitMsg(m => m.type === 'joined', 'guest J joined');
    await J1.waitFor(s => s.phase === 'lobby' && s.players.length === 2, 'game J lobby');
    check('chat reports open in the lobby', J1.state.chatOpen === true, J1.state.chatOpen);
    J1.send({ type: 'chat', text: 'Good luck everybody' });
    await J2.waitFor(s => (s.chat || []).some(e => e.kind === 'chat' && e.text === 'Good luck everybody' && e.name === 'JayOne'), 'lobby chat reaches the other player');
    check('free text chat is delivered in the lobby', J2.state.chat.some(e => e.text === 'Good luck everybody'));
    J2.send({ type: 'chat', text: '<b>bold</b> talk' });
    await J1.waitFor(s => (s.chat || []).some(e => e.text === '<b>bold</b> talk'), 'second lobby chat delivered');
    check('chat text is carried as raw text for the client to escape', J1.state.chat.some(e => e.text === '<b>bold</b> talk'));
    J2.send({ type: 'reaction', emoji: '😂' });
    const fxJ = await J1.waitMsg(m => m.type === 'reactionFx' && m.emoji === '😂', 'lobby reaction fx');
    check('a preset reaction in the lobby is relayed as an animated event', fxJ.seat === 1 && fxJ.name === 'JayTwo', fxJ);
    await J1.waitFor(s => (s.chat || []).some(e => e.kind === 'reaction' && e.emoji === '😂' && e.name === 'JayTwo'), 'reaction lands in the chat log state');
    check('the reaction also lands in the chat log', J1.state.chat.some(e => e.kind === 'reaction' && e.emoji === '😂' && e.name === 'JayTwo'));

    const stopsJ = [J1, J2].map(c => autoplay(c, { bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }), card: () => followCard(c) }));
    J1.send({ type: 'startGame' });
    await J1.waitFor(s => s.phase === 'bidding', 'game J bidding opens');
    check('chat reports closed once the hand starts', J1.state.chatOpen === false, J1.state.chatOpen);
    J1.send({ type: 'chat', text: 'secret plans partner' });
    await sleep(350);
    check('text chat during bidding is rejected with the no table talk notice', J1.errors.some(e => e.includes('Chat is closed during play. No table talk.')), J1.errors);
    check('the rejected chat never reaches the table', !(J2.state.chat || []).some(e => e.text === 'secret plans partner'));
    await J1.waitFor(s => s.phase === 'playing', 'game J play begins');
    J1.send({ type: 'chat', text: 'still secret' });
    await sleep(350);
    check('text chat during play is rejected too', J1.errors.filter(e => e.includes('Chat is closed during play')).length >= 2, J1.errors);
    J2.send({ type: 'reaction', emoji: '♠' });
    await sleep(350);
    check('a non preset reaction is rejected during play (no suit symbols at the table)', J2.errors.some(e => e.includes('not on the table')), J2.errors);
    J2.send({ type: 'reaction', emoji: '😎' });
    const fxJ2 = await J1.waitMsg(m => m.type === 'reactionFx' && m.emoji === '😎', 'in play reaction fx');
    check('a preset reaction during play is relayed to the table', fxJ2.seat === 1 && fxJ2.name === 'JayTwo', fxJ2);
    // Between hands: stop the drivers and finish the hand manually.
    // Nobody sends nextHand, so the hand summary persists and the
    // between hands chat check is exact rather than a race.
    for (const stop of stopsJ) stop();
    await driveToHandEnd([J1, J2]);
    check('chat reports open again between hands', J1.state.chatOpen === true, J1.state.chatOpen);
    J1.send({ type: 'chat', text: 'Good hand all' });
    await J2.waitFor(s => (s.chat || []).some(e => e.text === 'Good hand all'), 'between hands chat delivered');
    check('text chat is accepted again between hands', J2.state.chat.some(e => e.text === 'Good hand all'));
    J1.close(); J2.close();

    // ============ GAME K1: renege attempt with the toggle OFF is rejected ============
    console.log('\nGAME K1 - Renege Call Outs off: an off suit play is refused as before');
    const K1A = new Client('Alpha'), K1B = new Client('Bravo'), K1C = new Client('Charlie'), K1D = new Client('Delta');
    for (const c of [K1A, K1B, K1C, K1D]) await c.connect();
    K1A.send({ type: 'create', name: 'Alpha' });
    const joinedK1 = await K1A.waitMsg(m => m.type === 'joined', 'host K1 joined');
    for (const c of [K1B, K1C, K1D]) { c.send({ type: 'join', code: joinedK1.code, name: c.name }); await c.waitMsg(m => m.type === 'joined', c.name + ' K1 joined'); }
    check('Renege Call Outs default OFF in a new room', K1A.state.settings.renegeCallOuts === false, K1A.state.settings);
    const k1 = { tried: false };
    const stopsK1 = [K1A, K1B, K1C, K1D].map(c => autoplay(c, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      card: s => {
        if (c === K1B && !k1.tried && s.trick.length) {
          const led = G.effectiveSuit(s.trick[0].card, s.settings);
          const hasLed = s.you.hand.some(x => G.effectiveSuit(x, s.settings) === led);
          const off = s.you.hand.find(x => G.effectiveSuit(x, s.settings) !== led);
          if (hasLed && off) { k1.tried = true; return off.id; }
        }
        return followCard(c);
      },
    }));
    K1A.send({ type: 'startGame' });
    await until(() => k1.tried && K1B.errors.some(e => e.includes('follow suit')), 'off suit attempt rejected with the toggle off', 240000);
    check('toggle OFF: an off suit play while holding the led suit is rejected', K1B.errors.some(e => e.includes('follow suit')), K1B.errors);
    await K1A.waitFor(s => !!s.lastHand, 'K1 hand completes legally');
    check('toggle OFF: the hand still completes all 13 tricks', K1A.state.lastHand.tricks.reduce((a, b) => a + b, 0) === 13, K1A.state.lastHand.tricks);
    for (const stop of stopsK1) stop();
    for (const c of [K1A, K1B, K1C, K1D]) c.close();

    // ============ GAME K2: renege with the toggle ON, call outs adjudicated ============
    console.log('\nGAME K2 - Renege Call Outs on: a real renege, a proven call, a false call');
    const KA = new Client('Alpha'), KB = new Client('Bravo'), KC = new Client('Charlie'), KD = new Client('Delta');
    for (const c of [KA, KB, KC, KD]) await c.connect();
    KA.send({ type: 'create', name: 'Alpha' });
    const joinedK2 = await KA.waitMsg(m => m.type === 'joined', 'host K2 joined');
    for (const c of [KB, KC, KD]) { c.send({ type: 'join', code: joinedK2.code, name: c.name }); await c.waitMsg(m => m.type === 'joined', c.name + ' K2 joined'); }
    KA.send({ type: 'setSettings', settings: { renegeCallOuts: true } });
    await KA.waitFor(s => s.settings.renegeCallOuts === true, 'renege rule set');
    check('Renege Call Outs toggle appears in settings once the host activates it', KA.state.settings.renegeCallOuts === true, KA.state.settings);
    KA.send({ type: 'callOut', accusedSeat: 1, trickN: 1 });
    await sleep(300);
    check('a call out before any book is complete is refused', KA.errors.some(e => e.includes('books are on the table') || e.includes('No completed books')), KA.errors);
    const k2 = { done: false, trickN: null };
    const stopsK2 = [KA, KB, KC, KD].map(c => autoplay(c, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      card: s => {
        if (c === KB && !k2.done && s.trick.length) {
          const led = G.effectiveSuit(s.trick[0].card, s.settings);
          const hasLed = s.you.hand.some(x => G.effectiveSuit(x, s.settings) === led);
          const off = s.you.hand.find(x => G.effectiveSuit(x, s.settings) !== led);
          if (hasLed && off) { k2.done = true; k2.trickN = s.tricksWon.reduce((a, b) => a + b, 0) + 1; return off.id; }
        }
        return followCard(c);
      },
    }));
    KA.send({ type: 'startGame' });
    await until(() => k2.done, 'Bravo reneges at the first opportunity', 240000);
    await KA.waitFor(s => (s.handTricks || []).length >= k2.trickN, 'the reneged book is on record');
    check('toggle ON: the off suit play was accepted and the book recorded', (KA.state.handTricks || []).length >= k2.trickN && KA.state.handTricks[k2.trickN - 1].plays.some(p => p.seat === 1), KA.state.handTricks && KA.state.handTricks.length);
    check('the public book record carries no secret held suit data', !('renege' in KA.state.handTricks[k2.trickN - 1].plays[0]) && !('heldCardLabel' in KA.state.handTricks[k2.trickN - 1].plays[0]), Object.keys(KA.state.handTricks[k2.trickN - 1].plays[0]));
    // Stop the drivers: the rest of the hand is driven manually so no
    // nextHand can fire before the call outs land.
    for (const stop of stopsK2) stop();
    KA.send({ type: 'callOut', accusedSeat: 2, trickN: 1 });
    await sleep(300);
    check('accusing your own partner is refused', KA.errors.some(e => e.includes('own partner')), KA.errors);
    KA.send({ type: 'callOut', accusedSeat: 1, trickN: k2.trickN });
    const coProven = await KA.waitMsg(m => m.type === 'callOutResult' && m.accuserSeat === 0, 'proven call out result');
    check('a true accusation on the right book resolves RENEGE PROVEN', coProven.proven === true && coProven.accusedSeat === 1 && coProven.trickN === k2.trickN && coProven.penalizedTeam === 1, coProven);
    check('the proof names the led suit card the accused held at that moment', typeof coProven.heldCardLabel === 'string' && coProven.heldCardLabel.length > 0, coProven.heldCardLabel);
    const coProvenB = await KB.waitMsg(m => m.type === 'callOutResult' && m.proven === true, 'proven result reaches the accused too');
    check('the call out result is announced to the whole table', coProvenB.accuserName === 'Alpha', coProvenB);
    KC.send({ type: 'callOut', accusedSeat: 3, trickN: 1 });
    await sleep(300);
    check('a second accusation by the same team in the same hand is refused', KC.errors.some(e => e.includes('already called one out')), KC.errors);
    KD.send({ type: 'callOut', accusedSeat: 0, trickN: 1 });
    const coFalse = await KD.waitMsg(m => m.type === 'callOutResult' && m.accuserSeat === 3, 'false call out result');
    check('a false accusation (clean player) resolves against the accusing team', coFalse.proven === false && coFalse.penalizedTeam === 1 && coFalse.heldCardLabel === null, coFalse);
    await driveToHandEnd([KA, KB, KC, KD]);
    const lhK = KA.state.lastHand;
    check('K2 hand reached its summary with both call outs on record', !!lhK && JSON.stringify(lhK.bookAdjust) === '[0,-6]', lhK && lhK.bookAdjust);
    const rawT1 = lhK.tricks[1] + lhK.tricks[3];
    check('the reneging team lost 3 books and the false accusing team lost 3 more at scoring', lhK.results[1].teamTricks === Math.max(0, rawT1 - 6), { adjusted: lhK.results[1].teamTricks, raw: rawT1 });
    let kMathOk = true;
    for (const res of lhK.results) {
      const adj = G.adjustTeamTricks(res.seats.map(seat => lhK.tricks[seat]), lhK.bookAdjust[res.team]);
      const expect = G.scoreTeam(res.seats.map(() => num(3)), adj, 0);
      if (expect.total !== res.total || expect.teamTricks !== res.teamTricks) kMathOk = false;
    }
    check('K2 hand totals match the independent recomputation with adjustments', kMathOk, lhK.results.map(r => r.total));
    check('accusation records show one used call per team with their outcomes', KA.state.accusations[0].used === true && KA.state.accusations[0].proven === true && KA.state.accusations[1].used === true && KA.state.accusations[1].proven === false, KA.state.accusations);
    for (const c of [KA, KB, KC, KD]) c.close();

    // ============ GAME K3: a call out during handEnd re-scores the hand ============
    console.log('\nGAME K3 - a false call out at the hand summary re-scores the hand');
    const K3H = new Client('HostK');
    await K3H.connect();
    K3H.send({ type: 'create', name: 'HostK' });
    await K3H.waitMsg(m => m.type === 'joined', 'host K3 joined');
    K3H.send({ type: 'setSettings', settings: { renegeCallOuts: true } });
    await K3H.waitFor(s => s.settings.renegeCallOuts === true, 'K3 renege rule set');
    K3H.send({ type: 'startGame' });
    // A 10 book blowout on hand 1 ends the game on the spot (the 10 on
    // the first hand rule), so restart until a hand ends normally.
    for (let attempt = 0; attempt < 6 && K3H.state.phase !== 'handEnd'; attempt++) {
      await driveToHandEnd([K3H]);
      if (K3H.state.phase === 'gameOver') {
        K3H.send({ type: 'playAgain' });
        await K3H.waitFor(s => s.phase === 'lobby', 'K3 back to lobby after a blowout');
        K3H.send({ type: 'startGame' });
      }
    }
    check('K3 hand ends with the bots never reneging (any call is false)', K3H.state.phase === 'handEnd' && !!K3H.state.lastHand, K3H.state.phase);
    const lhBefore = K3H.state.lastHand;
    K3H.send({ type: 'callOut', accusedSeat: 1, trickN: 1 });
    const coK3 = await K3H.waitMsg(m => m.type === 'callOutResult', 'K3 call out result');
    check('a call out is accepted during the hand summary', coK3.proven === false && coK3.penalizedTeam === K3H.state.you.team, coK3);
    await K3H.waitFor(s => !!s.lastHand && s.lastHand.bookAdjust && s.lastHand.bookAdjust[K3H.state.you.team] === -3, 'hand re-scored with the penalty');
    const lhK3 = K3H.state.lastHand;
    const myTeam = K3H.state.you.team;
    const rawMine = lhK3.tricks[myTeam] + lhK3.tricks[myTeam + 2];
    check('the re-scored hand takes 3 books off the accusing team', lhK3.results[myTeam].teamTricks === Math.max(0, rawMine - 3), { adjusted: lhK3.results[myTeam].teamTricks, raw: rawMine });
    check('the re-scored totals differ from the first scoring where the penalty bites', rawMine >= 3 ? lhK3.results[myTeam].total !== lhBefore.results[myTeam].total || lhK3.results[myTeam].teamTricks !== lhBefore.results[myTeam].teamTricks : true, { before: lhBefore.results[myTeam].total, after: lhK3.results[myTeam].total });
    check('the board scores match the re-scored hand', JSON.stringify(K3H.state.scores) === JSON.stringify(lhK3.scores), K3H.state.scores);
    K3H.close();

    // ============ GAME L: Dealer's Kitty trades of 0, 1, and 2 cards ============
    console.log('\nGAME L - Dealer\u2019s Kitty: the dealer trades 0, 1, and 2 cards before bidding');
    async function dealerSwapGame(n) {
      const host = new Client('DHost' + n), guest = new Client('DGuest' + n);
      await host.connect(); await guest.connect();
      host.send({ type: 'create', name: host.name });
      const joinedL = await host.waitMsg(m => m.type === 'joined', 'host L' + n + ' joined');
      guest.send({ type: 'join', code: joinedL.code, name: guest.name });
      await guest.waitMsg(m => m.type === 'joined', 'guest L' + n + ' joined');
      host.send({ type: 'setSettings', settings: { kitty: 'dealer' } });
      await host.waitFor(s => s.settings.kitty === 'dealer', 'dealer kitty mode set, game L' + n);
      if (n === 0) check('the host can set the Kitty mode to Dealer\u2019s', host.state.settings.kitty === 'dealer', host.state.settings);
      host.send({ type: 'startGame' });
      await host.waitFor(s => s.phase === 'kitty' && s.handNumber === 1, 'dealer kitty phase opens hand 1, game L' + n);
      await guest.waitFor(s => s.phase === 'kitty' && s.handNumber === 1, 'guest sees the kitty phase, game L' + n);
      const ks = host.state;
      check(`L${n}: hand 1 opens with the dealer kitty phase before any bidding`, ks.kittyWinnerIdx === ks.dealerIdx && ks.dealerIdx === 0 && ks.players.every(p => p.bid === null), { winner: ks.kittyWinnerIdx, dealer: ks.dealerIdx });
      check(`L${n}: everyone holds 13 cards and the kitty counts 2`, ks.players.every(p => p.cardCount === 13) && ks.kittyCount === 2 && host.state.you.hand.length === 13, { counts: ks.players.map(p => p.cardCount), kittyCount: ks.kittyCount });
      check(`L${n}: only the dealer can see the 2 kitty cards`, host.state.you.kittyCards.length === 2 && guest.state.you.kittyCards.length === 0, { host: host.state.you.kittyCards.length, guest: guest.state.you.kittyCards.length });
      guest.send({ type: 'kittySwap', cardIds: [] });
      await sleep(300);
      check(`L${n}: a non dealer cannot work the kitty`, guest.errors.some(e => e.includes('dealer works this kitty')), guest.errors);
      const kittyIds = host.state.you.kittyCards.map(c => c.id);
      const beforeIds = host.state.you.hand.map(c => c.id);
      if (n === 2) {
        host.send({ type: 'kittySwap', cardIds: beforeIds.slice(0, 3) });
        await sleep(300);
        check('L2: trading 3 cards is refused, the kitty holds only 2', host.errors.some(e => e.includes('Trade 0, 1, or 2')), host.errors);
      }
      const picks = beforeIds.slice(0, n);
      host.send({ type: 'kittySwap', cardIds: picks });
      await host.waitFor(s => s.phase === 'bidding' && s.handNumber === 1, 'bidding follows the trade, game L' + n);
      const afterIds = host.state.you.hand.map(c => c.id);
      check(`L${n}: after trading ${n}, the dealer still holds 13 cards`, afterIds.length === 13, afterIds.length);
      check(`L${n}: the dealer took the first ${n} kitty card(s), gave up the picked card(s), and no more`,
        kittyIds.slice(0, n).every(id => afterIds.includes(id)) && picks.every(id => !afterIds.includes(id)) && (n === 2 || !afterIds.includes(kittyIds[n])),
        { kittyIds, picks, afterIds });
      if (n === 0) check('L0: trading nothing leaves the dealt hand untouched', JSON.stringify(afterIds.slice().sort()) === JSON.stringify(beforeIds.slice().sort()));
      await driveToHandEnd([host, guest]);
      check(`L${n}: the hand plays out all 13 tricks`, host.state.lastHand.tricks.reduce((a, b) => a + b, 0) === 13, host.state.lastHand.tricks);
      host.close(); guest.close();
    }
    await dealerSwapGame(0);
    await dealerSwapGame(1);
    await dealerSwapGame(2);

    // ============ GAME M: JJDD stacked with Dealer's Kitty, full game ============
    console.log('\nGAME M - JJDD plus Dealer\u2019s Kitty stacked, points target 250, bots fill the table');
    const M1 = new Client('StackHost');
    await M1.connect();
    M1.send({ type: 'create', name: 'StackHost' });
    await M1.waitMsg(m => m.type === 'joined', 'host M joined');
    M1.send({ type: 'setSettings', settings: { jjdd: true, kitty: 'dealer', targetScore: 250 } });
    await M1.waitFor(s => s.settings.jjdd === true && s.settings.kitty === 'dealer' && s.settings.targetScore === 250, 'game M rules set');
    check('host can stack JJDD with the Dealer\u2019s Kitty at the 250 target', M1.state.settings.jjdd && M1.state.settings.kitty === 'dealer' && M1.state.settings.targetScore === 250, M1.state.settings);
    const tenRestartM = makeTenRestarter(M1);
    const stopM = autoplay(M1, { bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }), onPhase: tenRestartM });
    M1.send({ type: 'startGame' });
    await M1.waitFor(s => s.phase === 'gameOver' && s.gameOverReason !== 'tenOnFirst', 'game M plays to a winner', 420000);
    stopM();
    const playedIds = new Set();
    const handTricksM = new Map();
    let sawDealerKittyM = false;
    for (const m of M1.inbox) {
      if (m.type !== 'state') continue;
      if (m.phase === 'kitty' && m.kittyWinnerIdx === m.dealerIdx) sawDealerKittyM = true;
      if ((m.phase === 'handEnd' || m.phase === 'gameOver') && m.lastHand) {
        if (m.handTricks) for (const t of m.handTricks) for (const p of t.plays) playedIds.add(p.card.id);
        handTricksM.set(m.lastHand.handNumber, m.lastHand.tricks.reduce((a, b) => a + b, 0));
      }
    }
    check('game M: the dealer kitty phase ran with the dealer working it', sawDealerKittyM === true);
    check('game M: scored hands played 13 tricks each', handTricksM.size >= 2 && [...handTricksM.values()].every(v => v === 13), [...handTricksM.entries()]);
    check('game M: the full 54 deck circulated (red deuces and both jokers hit the table)', playedIds.has('H2') && playedIds.has('C2') && playedIds.has('BIG') && playedIds.has('LITTLE'), ['H2', 'C2', 'BIG', 'LITTLE'].filter(id => playedIds.has(id)));
    check('game M has a winning team at the 250 target', (M1.state.winnerTeam === 0 || M1.state.winnerTeam === 1) && M1.state.scores[M1.state.winnerTeam] >= 250 && M1.state.gameOverReason === 'target', { winner: M1.state.winnerTeam, scores: M1.state.scores, reason: M1.state.gameOverReason });
    M1.close();

    // ============ GAME N: Dealer's Kitty with Blind Bids, the skip rule ============
    console.log('\nGAME N - Dealer\u2019s Kitty plus Blind Bids: a dealer team blind skips the trade, an opposing blind does not');
    const NA = new Client('Alpha'), NB = new Client('Bravo'), NC = new Client('Charlie'), ND = new Client('Delta');
    const NALL = [NA, NB, NC, ND];
    for (const c of NALL) await c.connect();
    NA.send({ type: 'create', name: 'Alpha' });
    const joinedN = await NA.waitMsg(m => m.type === 'joined', 'host N joined');
    for (const c of [NB, NC, ND]) { c.send({ type: 'join', code: joinedN.code, name: c.name }); await c.waitMsg(m => m.type === 'joined', c.name + ' N joined'); }
    NA.send({ type: 'setSettings', settings: { blindBids: true, kitty: 'dealer', targetScore: 750 } });
    await NA.waitFor(s => s.settings.blindBids === true && s.settings.kitty === 'dealer' && s.settings.targetScore === 750, 'game N rules set');
    check('host can stack Blind Bids with the Dealer\u2019s Kitty', NA.state.settings.blindBids && NA.state.settings.kitty === 'dealer', NA.state.settings);
    // Per hand records scanned from every client's broadcast history:
    // the phases seen, whether a blind bid stood for team 0, and the
    // dealer's own view of the kitty (only the dealer's client ever
    // receives kitty cards, and only during the kitty phase).
    const bucketsN = new Map();
    const scanIdxN = [0, 0, 0, 0];
    let epochN = 0;
    function scanN() {
      NALL.forEach((c, ci) => {
        for (; scanIdxN[ci] < c.inbox.length; scanIdxN[ci]++) {
          const m = c.inbox[scanIdxN[ci]];
          if (m.type !== 'state' || !m.handNumber) continue;
          const key = epochN + ':' + m.handNumber;
          let b = bucketsN.get(key);
          if (!b) { b = { handNumber: m.handNumber, dealerIdx: m.dealerIdx, phases: new Set(), blindStood: false, dealerKittyView: null, dealerBidHand: null }; bucketsN.set(key, b); }
          b.phases.add(m.phase);
          if (m.teamBlind && m.teamBlind[0]) b.blindStood = true;
          if (ci === m.dealerIdx && m.you) {
            if (m.phase === 'kitty' && m.you.kittyCards && m.you.kittyCards.length) b.dealerKittyView = { kittyIds: m.you.kittyCards.map(x => x.id), handIds: m.you.hand.map(x => x.id) };
            if ((m.phase === 'bidding' || m.phase === 'playing') && !b.dealerBidHand && m.you.hand.length) b.dealerBidHand = m.you.hand.map(x => x.id);
          }
        }
      });
    }
    const bidPlanN = { Alpha: { type: 'bid', bidKind: 'nil' }, Charlie: { type: 'bid', bidKind: 'nil' }, Bravo: { type: 'bid', bidKind: 'num', bidValue: 1 }, Delta: { type: 'bid', bidKind: 'num', bidValue: 1 } };
    const tenRestartN0 = makeTenRestarter(NA);
    const stopsN = NALL.map(c => autoplay(c, {
      bid: () => bidPlanN[c.name],
      blind: () => (c.name === 'Alpha' ? { type: 'blindDeclare', value: 6 } : null),
      kittySwap: s => (s.teamBlind && s.teamBlind[0] && s.you.seat === s.dealerIdx && s.dealerIdx % 2 === 1 ? s.you.hand.slice(0, 1).map(x => x.id) : []),
      card: () => {
        const s = c.state;
        if (s.teamBlind && s.teamBlind[0]) return s.you.team === 0 ? duckCard(c) : winCard(c);
        return (s.you.seat === 0 || s.you.seat === 1) ? winCard(c) : duckCard(c);
      },
      onPhase: c === NA ? (s => { if (s.phase === 'gameOver' && s.gameOverReason === 'tenOnFirst' && s.handNumber === 1) epochN++; tenRestartN0(s); }) : undefined,
    }));
    NA.send({ type: 'startGame' });
    // Team 0 sinks on double Nil bids until it trails by 100 or more and
    // the blind window opens; Alpha declares Blind 6 on every window
    // and team 0 ducks the blind hands, so windows keep opening while
    // the dealer rotates through both teams.
    let caseA = null, caseB = null;
    const classifiedN = new Set();
    const t0N = Date.now();
    while (Date.now() - t0N < 600000 && !(caseA && caseB)) {
      scanN();
      const lhN = NA.state && NA.state.lastHand;
      if (lhN) {
        const key = epochN + ':' + lhN.handNumber;
        if (!classifiedN.has(key)) {
          classifiedN.add(key);
          const b = bucketsN.get(key);
          if (b && b.blindStood) {
            if (b.dealerIdx % 2 === 0) caseA = b; // the dealer's own team declared blind
            else caseB = b;                      // only the opposing team declared blind
          }
        }
      }
      await sleep(150);
    }
    for (const stop of stopsN) stop();
    check('a blind hand with the dealer on the declaring team was observed', !!caseA, [...classifiedN]);
    if (caseA) check('dealer team blind: the kitty phase never ran and the dealer never saw the kitty', !caseA.phases.has('kitty') && caseA.dealerKittyView === null, { phases: [...caseA.phases], hand: caseA.handNumber });
    check('a blind hand with the dealer on the other team was observed', !!caseB, [...classifiedN]);
    if (caseB) {
      check('opposing team blind: the dealer kitty phase ran and the dealer saw the 2 kitty cards', caseB.phases.has('kitty') && !!caseB.dealerKittyView && caseB.dealerKittyView.kittyIds.length === 2, caseB.dealerKittyView);
      check('opposing team blind: the dealer trade landed (first kitty card in hand, traded card gone)',
        !!caseB.dealerBidHand && caseB.dealerBidHand.includes(caseB.dealerKittyView.kittyIds[0]) && !caseB.dealerBidHand.includes(caseB.dealerKittyView.handIds[0]),
        { kittyIds: caseB.dealerKittyView.kittyIds, traded: caseB.dealerKittyView.handIds[0], bidHand: caseB.dealerBidHand });
    }
    for (const c of NALL) c.close();

    // ============ GAME O: multi table, one player seated in two rooms ============
    console.log('\nGAME O - multi table: one player in two rooms at once, isolated state, background game completes');
    const OH = new Client('OtherHost');
    await OH.connect();
    OH.send({ type: 'create', name: 'OtherHost' });
    const joinedOB = await OH.waitMsg(m => m.type === 'joined', 'host O joined');
    const oCodeB = joinedOB.code;
    // The multi table player: one socket hosts room A, a second socket
    // sits in room B. That is exactly what the browser table manager
    // does: one WebSocket per room, one seat per socket.
    const OMA = new Client('Multi'), OMB = new Client('Multi');
    await OMA.connect(); await OMB.connect();
    OMA.send({ type: 'create', name: 'Multi' });
    const joinedOA = await OMA.waitMsg(m => m.type === 'joined', 'multi host A joined');
    const oCodeA = joinedOA.code;
    OMB.send({ type: 'join', code: oCodeB, name: 'Multi' });
    const joinedOMB = await OMB.waitMsg(m => m.type === 'joined', 'multi guest B joined');
    await OMA.waitFor(s => !!s.code, 'room A state arrives');
    await OMB.waitFor(s => !!s.code, 'room B state arrives');
    check('one player holds seats in two different rooms at once', oCodeA !== oCodeB && OMA.state.code === oCodeA && OMB.state.code === oCodeB, { oCodeA, oCodeB });
    OMA.send({ type: 'chat', text: 'room A table talk only' });
    await OMA.waitFor(s => (s.chat || []).some(e => e.text === 'room A table talk only'), 'room A chat lands in room A');
    await sleep(300);
    check('chat stays inside its own room (nothing leaks into room B)', !(OMB.state.chat || []).some(e => e.text === 'room A table talk only'), (OMB.state.chat || []).length);
    // Reload restore: both sockets drop, and both seats come back by
    // token, exactly how the browser restores its saved table list.
    const oTokenA = joinedOA.token, oTokenB = joinedOMB.token, oIdA = joinedOA.playerId, oIdB = joinedOMB.playerId;
    OMA.close(); OMB.close();
    await sleep(300);
    const OMA2 = new Client('Multi'), OMB2 = new Client('Multi');
    await OMA2.connect(); await OMB2.connect();
    OMA2.send({ type: 'join', code: oCodeA, name: 'Multi', token: oTokenA });
    const reOA = await OMA2.waitMsg(m => m.type === 'joined', 'multi rejoins room A');
    OMB2.send({ type: 'join', code: oCodeB, name: 'Multi', token: oTokenB });
    const reOB = await OMB2.waitMsg(m => m.type === 'joined', 'multi rejoins room B');
    check('reload restore reclaims both seats by token, one per room', reOA.rejoined === true && reOA.playerId === oIdA && reOB.rejoined === true && reOB.playerId === oIdB, { a: reOA.rejoined, b: reOB.rejoined });
    // Room B becomes the background table: it plays a full game to a
    // winner while room A is the active table, driven by hand.
    OH.send({ type: 'setSettings', settings: { targetScore: 250 } });
    await OH.waitFor(s => s.settings.targetScore === 250, 'room B target set to 250');
    const tenRestartO = makeTenRestarter(OH);
    const stopOH = autoplay(OH, { bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }), onPhase: tenRestartO });
    OH.send({ type: 'startGame' });
    OMA2.send({ type: 'startGame' });
    // Room B stalls at the multi player's first bid (bots bid after
    // her, the host bids later in the order), so at this moment her
    // room B seat provably has no bid. She bids in room A only.
    await OMA2.waitFor(s => s.phase === 'bidding' && s.bidTurn === s.you.seat, 'room A reaches the multi player bid');
    OMA2.send({ type: 'bid', bidKind: 'num', bidValue: 4 });
    await OMA2.waitFor(s => !!s.you.bid, 'room A records the bid');
    check('acting in room A lands only in room A (room B shows no bid from the same player)', OMB2.state.you.bid === null && OMB2.state.code === oCodeB && OMB2.state.bidTurn === OMB2.state.you.seat, { bBid: OMB2.state.you.bid, bTurn: OMB2.state.bidTurn });
    const stopOMB = autoplay(OMB2, { bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }) });
    await driveToHandEnd([OMA2]);
    check('room A hand completes on its own: 13 tricks, still room A', !!OMA2.state.lastHand && OMA2.state.lastHand.tricks.reduce((a, b) => a + b, 0) === 13 && OMA2.state.code === oCodeA, OMA2.state.lastHand && OMA2.state.lastHand.tricks);
    check('room B was live and playing while room A was being driven by hand', OMB2.inbox.some(m => m.type === 'state' && m.code === oCodeB && m.phase === 'playing'), OMB2.state && OMB2.state.phase);
    await OH.waitFor(s => s.phase === 'gameOver' && s.gameOverReason !== 'tenOnFirst', 'background room B plays to a winner', 420000);
    stopOH(); stopOMB();
    check('the background table completed a full game while the player was active elsewhere', (OH.state.winnerTeam === 0 || OH.state.winnerTeam === 1) && OH.state.handNumber >= 2 && OMB2.state.phase === 'gameOver' && OMB2.state.code === oCodeB, { winner: OH.state.winnerTeam, hands: OH.state.handNumber, bPhase: OMB2.state.phase });
    check('room B finishing never touched room A: still its own hand 1 result', OMA2.state.code === oCodeA && !!OMA2.state.lastHand && OMA2.state.lastHand.handNumber === 1, { aPhase: OMA2.state.phase, aHand: OMA2.state.lastHand && OMA2.state.lastHand.handNumber });
    OH.close(); OMA2.close(); OMB2.close();

    // ============ GAME P1: career stats, one hand counted exactly ============
    console.log('\nGAME P1 - player records: one scripted hand lands on the record exactly once');
    const P1 = new Client('StatPat');
    await P1.connect();
    P1.send({ type: 'create', name: 'StatPat', playerId: 'test-pat-0001' });
    await P1.waitMsg(m => m.type === 'joined', 'host P1 joined');
    await P1.waitFor(s => s.phase === 'lobby', 'P1 lobby');
    check('a fresh player ID starts with an empty record riding on state', !!P1.state.you.stats && P1.state.you.stats.gamesPlayed === 0 && P1.state.you.stats.booksWon === 0 && P1.state.you.stats.name === 'StatPat', P1.state.you.stats);
    P1.send({ type: 'startGame' });
    await driveToHandEnd([P1]);
    const lhP1 = P1.state.lastHand;
    const seatP1 = P1.state.you.seat;
    const overP1 = P1.state.phase === 'gameOver';
    check('P1 hand completed all 13 tricks', !!lhP1 && lhP1.tricks.reduce((a, b) => a + b, 0) === 13, lhP1 && lhP1.tricks);
    const statsP1 = await finalizeAndRead(P1, P1);
    check('P1 record: the hand is counted once and the books match the hand record exactly', !!statsP1 && statsP1.handsPlayed === 1 && statsP1.booksWon === lhP1.tricks[seatP1], { stats: statsP1, handTricks: lhP1.tricks, seat: seatP1 });
    check('P1 record: game counted only if the hand ended the game', !!statsP1 && statsP1.gamesPlayed === (overP1 ? 1 : 0) && statsP1.tenOnFirst === (overP1 && lhP1.tenOnFirstTeam === P1.state.you.team ? 1 : 0), { stats: statsP1, over: overP1 });
    const meP1 = P1.state.players[seatP1];
    check('P1 table line: my seat shows the career summary, bots show none', !!meP1.career && meP1.career.booksWon === statsP1.booksWon && meP1.career.gamesWon === statsP1.gamesWon && P1.state.players.filter(p => p.isBot).every(p => p.career === null), P1.state.players.map(p => p.career));
    P1.close();

    // ============ GAME P1b: a Nil bid lands on the record ============
    console.log('\nGAME P1b - player records: a Nil bid is counted, made or busted by the books');
    const PN = new Client('NilPat');
    await PN.connect();
    PN.send({ type: 'create', name: 'NilPat', playerId: 'test-nil-0001' });
    await PN.waitMsg(m => m.type === 'joined', 'host P1b joined');
    PN.send({ type: 'startGame' });
    // Drive one hand by hand (no autoplay, so no early nextHand): the
    // host bids Nil, everyone else follows the standard drivers.
    {
      const t0 = Date.now();
      let donePN = false;
      while (Date.now() - t0 < 180000 && !donePN) {
        const s = PN.state;
        if (s) {
          if (s.phase === 'handEnd' || s.phase === 'gameOver') donePN = true;
          else if (s.phase === 'bidding' && s.bidTurn === s.you.seat && !s.you.bid) PN.send({ type: 'bid', bidKind: 'nil' });
          else if (s.phase === 'playing' && s.currentTurn === s.you.seat && s.you.legal.length) PN.send({ type: 'playCard', cardId: followCard(PN) });
        }
        if (!donePN) await sleep(90);
      }
      if (!donePN) throw new Error('P1b hand did not complete');
    }
    const lhPN = PN.state.lastHand;
    const seatPN = PN.state.you.seat;
    check('P1b hand recorded the Nil bid', !!lhPN && lhPN.bids[seatPN] === 'Nil', lhPN && lhPN.bids);
    const statsPN = await finalizeAndRead(PN, PN);
    check('P1b record: one Nil bid, made exactly when the bidder took no books', !!statsPN && statsPN.nilsBid === 1 && statsPN.nilsMade === (lhPN.tricks[seatPN] === 0 ? 1 : 0) && statsPN.handsPlayed === 1 && statsPN.booksWon === lhPN.tricks[seatPN], { stats: statsPN, tricks: lhPN.tricks, seat: seatPN });
    PN.close();

    // ============ GAME P2: the record follows the player across rooms ============
    console.log('\nGAME P2 - player records: stats accumulate across two rooms, a second player stays separate');
    async function playTrackedGame(hostClient, guestClient, label) {
      // Records are cumulative across rooms, so settle waits compare
      // against the gamesPlayed each player carried INTO this game.
      const baseOf = c => (c.state && c.state.you.stats) ? c.state.you.stats.gamesPlayed : 0;
      const baseHost = baseOf(hostClient);
      const baseGuest = guestClient ? baseOf(guestClient) : 0;
      const stops = [];
      const restart = makeTenRestarter(hostClient);
      stops.push(autoplay(hostClient, { bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }), onPhase: restart }));
      if (guestClient) stops.push(autoplay(guestClient, { bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }) }));
      hostClient.send({ type: 'startGame' });
      await hostClient.waitFor(s => s.phase === 'gameOver' && s.gameOverReason !== 'tenOnFirst', label + ' plays to a winner', 420000);
      for (const stop of stops) stop();
      // The game over finalize is followed by a fresh broadcast carrying
      // the settled record; wait until it lands before reading stats.
      await until(() => {
        const exp = careerFromInbox(hostClient);
        return hostClient.state.you.stats && hostClient.state.you.stats.gamesPlayed === baseHost + exp.games && exp.games >= 1;
      }, label + ' record settled', 20000);
      if (guestClient) {
        await until(() => {
          const exp = careerFromInbox(guestClient);
          return guestClient.state.you.stats && guestClient.state.you.stats.gamesPlayed === baseGuest + exp.games && exp.games >= 1;
        }, label + ' guest record settled', 20000);
      }
    }
    const P2 = new Client('Pat');
    await P2.connect();
    P2.send({ type: 'create', name: 'Pat', playerId: 'test-pat-0002' });
    await P2.waitMsg(m => m.type === 'joined', 'host P2 joined');
    P2.send({ type: 'setSettings', settings: { targetScore: 250 } });
    await P2.waitFor(s => s.settings.targetScore === 250, 'P2 room 1 target set');
    await playTrackedGame(P2, null, 'P2 room 1');
    const expP2a = careerFromInbox(P2);
    const stP2a = P2.state.you.stats;
    check('P2 room 1: record matches the independent count (games, wins, hands, books, Bostons, 10s)', !!stP2a && stP2a.gamesPlayed === expP2a.games && stP2a.gamesWon === expP2a.wins && stP2a.handsPlayed === expP2a.hands && stP2a.booksWon === expP2a.books && stP2a.bostons === expP2a.bostons && stP2a.tenOnFirst === expP2a.tens, { stats: stP2a, expected: expP2a });
    P2.close();
    // Room 2: same player ID, new room, plus a second human with her own ID.
    const P2b = new Client('Pat'), P2S = new Client('Sam');
    await P2b.connect(); await P2S.connect();
    P2b.send({ type: 'create', name: 'Pat', playerId: 'test-pat-0002' });
    const joinedP2b = await P2b.waitMsg(m => m.type === 'joined', 'host P2 room 2 joined');
    P2S.send({ type: 'join', code: joinedP2b.code, name: 'Sam', playerId: 'test-sam-0001' });
    await P2S.waitMsg(m => m.type === 'joined', 'Sam joins P2 room 2');
    P2b.send({ type: 'setSettings', settings: { targetScore: 250 } });
    await P2b.waitFor(s => s.settings.targetScore === 250 && s.players.length === 2, 'P2 room 2 set');
    await playTrackedGame(P2b, P2S, 'P2 room 2');
    const expP2b = careerFromInbox(P2b), expSam = careerFromInbox(P2S);
    const stP2b = P2b.state.you.stats, stSam = P2S.state.you.stats;
    check('P2 room 2: the record followed the player ID into a new room and kept accumulating', !!stP2b && stP2b.gamesPlayed === expP2a.games + expP2b.games && stP2b.handsPlayed === expP2a.hands + expP2b.hands && stP2b.booksWon === expP2a.books + expP2b.books && stP2b.gamesWon === expP2a.wins + expP2b.wins, { stats: stP2b, room1: expP2a, room2: expP2b });
    check('P2 room 2: the second player ID holds its own separate record from the same games', !!stSam && stSam.gamesPlayed === expSam.games && stSam.handsPlayed === expSam.hands && stSam.booksWon === expSam.books && stSam.gamesPlayed < stP2b.gamesPlayed && stSam.name === 'Sam', { sam: stSam, expectedSam: expSam, patGames: stP2b.gamesPlayed });
    await sleep(700); // let the debounced store write land
    const diskP2 = JSON.parse(fs.readFileSync(STATS_TMP, 'utf8'));
    check('the stats file holds exactly the human player IDs (bots never get records)', JSON.stringify(Object.keys(diskP2).sort()) === JSON.stringify(['test-blind-0001', 'test-nil-0001', 'test-pat-0001', 'test-pat-0002', 'test-sam-0001']), Object.keys(diskP2));
    check('the stats file matches the live records', diskP2['test-pat-0002'].gamesPlayed === stP2b.gamesPlayed && diskP2['test-pat-0002'].booksWon === stP2b.booksWon && diskP2['test-sam-0001'].gamesPlayed === stSam.gamesPlayed, { diskPat: diskP2['test-pat-0002'], livePat: stP2b });
    P2b.close(); P2S.close();

    // ============ GAME P3a: a proven call out counts once, for both sides ============
    console.log('\nGAME P3a - player records: a proven renege call out lands once on each record');
    const RA = new Client('Ref'), RB = new Client('Ren'), RC = new Client('Cal'), RD = new Client('Dee');
    for (const c of [RA, RB, RC, RD]) await c.connect();
    RA.send({ type: 'create', name: 'Ref', playerId: 'test-ref-0001' });
    const joinedP3 = await RA.waitMsg(m => m.type === 'joined', 'host P3a joined');
    RB.send({ type: 'join', code: joinedP3.code, name: 'Ren', playerId: 'test-ren-0001' });
    await RB.waitMsg(m => m.type === 'joined', 'Ren P3a joined');
    for (const c of [RC, RD]) { c.send({ type: 'join', code: joinedP3.code, name: c.name }); await c.waitMsg(m => m.type === 'joined', c.name + ' P3a joined'); }
    RA.send({ type: 'setSettings', settings: { renegeCallOuts: true } });
    await RA.waitFor(s => s.settings.renegeCallOuts === true, 'P3a renege rule set');
    const p3 = { done: false, trickN: null };
    const stopsP3 = [RA, RB, RC, RD].map(c => autoplay(c, {
      bid: () => ({ type: 'bid', bidKind: 'num', bidValue: 3 }),
      card: s => {
        if (c === RB && !p3.done && s.trick.length) {
          const led = G.effectiveSuit(s.trick[0].card, s.settings);
          const hasLed = s.you.hand.some(x => G.effectiveSuit(x, s.settings) === led);
          const off = s.you.hand.find(x => G.effectiveSuit(x, s.settings) !== led);
          if (hasLed && off) { p3.done = true; p3.trickN = s.tricksWon.reduce((a, b) => a + b, 0) + 1; return off.id; }
        }
        return followCard(c);
      },
    }));
    RA.send({ type: 'startGame' });
    await until(() => p3.done, 'Ren reneges at the first opportunity', 240000);
    await RA.waitFor(s => (s.handTricks || []).length >= p3.trickN, 'the reneged book is on record, P3a');
    for (const stop of stopsP3) stop();
    RA.send({ type: 'callOut', accusedSeat: 1, trickN: p3.trickN });
    const coP3 = await RA.waitMsg(m => m.type === 'callOutResult' && m.accuserSeat === 0, 'P3a proven call out result');
    check('P3a call out resolves proven', coP3.proven === true && coP3.accusedSeat === 1, coP3);
    await driveToHandEnd([RA, RB, RC, RD]);
    const lhP3 = RA.state.lastHand;
    const statsRA = await finalizeAndRead(RA, RA);
    const statsRB = await finalizeAndRead(RB, RA);
    check('P3a records: the accuser banks exactly one proven call out and the hand counted once', !!statsRA && statsRA.callOutsProven === 1 && statsRA.callOutsCaught === 0 && statsRA.handsPlayed === 1 && statsRA.booksWon === lhP3.tricks[0], { stats: statsRA, tricks: lhP3.tricks });
    check('P3a records: the caught reneging player banks exactly one caught', !!statsRB && statsRB.callOutsCaught === 1 && statsRB.callOutsProven === 0 && statsRB.handsPlayed === 1 && statsRB.booksWon === lhP3.tricks[1], { stats: statsRB, tricks: lhP3.tricks });
    check('P3a: a seat with no player ID has no record and no career line', RC.state.you.stats === null && RC.state.players[RC.state.you.seat].career === null, RC.state.you.stats);
    for (const c of [RA, RB, RC, RD]) c.close();

    // ============ GAME P3b: a handEnd re-score does not double count ============
    console.log('\nGAME P3b - player records: a false call out at the summary re-scores without double counting');
    const P3H = new Client('HostS');
    await P3H.connect();
    P3H.send({ type: 'create', name: 'HostS', playerId: 'test-hostk-0001' });
    await P3H.waitMsg(m => m.type === 'joined', 'host P3b joined');
    P3H.send({ type: 'setSettings', settings: { renegeCallOuts: true } });
    await P3H.waitFor(s => s.settings.renegeCallOuts === true, 'P3b renege rule set');
    P3H.send({ type: 'startGame' });
    for (let attempt = 0; attempt < 6 && P3H.state.phase !== 'handEnd'; attempt++) {
      await driveToHandEnd([P3H]);
      if (P3H.state.phase === 'gameOver') {
        P3H.send({ type: 'playAgain' });
        await P3H.waitFor(s => s.phase === 'lobby', 'P3b back to lobby after a blowout');
        P3H.send({ type: 'startGame' });
      }
    }
    check('P3b hand ends at the summary (bots never renege, so the call is false)', P3H.state.phase === 'handEnd' && !!P3H.state.lastHand, P3H.state.phase);
    const beforeP3 = { ...P3H.state.you.stats };
    const seatP3 = P3H.state.you.seat;
    P3H.send({ type: 'callOut', accusedSeat: 1, trickN: 1 });
    const coP3b = await P3H.waitMsg(m => m.type === 'callOutResult', 'P3b call out result');
    check('P3b call out is accepted at the summary and resolves false', coP3b.proven === false && coP3b.penalizedTeam === P3H.state.you.team, coP3b);
    await P3H.waitFor(s => !!s.lastHand && s.lastHand.bookAdjust && s.lastHand.bookAdjust[P3H.state.you.team] === -3, 'P3b hand re-scored with the penalty');
    const lhP3b = P3H.state.lastHand;
    const statsP3b = await finalizeAndRead(P3H, P3H);
    check('P3b record: the re-scored hand counts its books and the hand exactly once', !!statsP3b && statsP3b.handsPlayed === beforeP3.handsPlayed + 1 && statsP3b.booksWon === beforeP3.booksWon + lhP3b.tricks[seatP3], { before: beforeP3, after: statsP3b, tricks: lhP3b.tricks, seat: seatP3 });
    check('P3b record: a false call out adds no proven and no caught', !!statsP3b && statsP3b.callOutsProven === beforeP3.callOutsProven && statsP3b.callOutsCaught === beforeP3.callOutsCaught, { before: beforeP3, after: statsP3b });
    P3H.close();

    // ============ GAME P4: no player ID, no record, game plays on ============
    console.log('\nGAME P4 - player records: a client with no player ID plays normally and keeps no record');
    const keysBeforeP4 = Object.keys(JSON.parse(fs.readFileSync(STATS_TMP, 'utf8'))).sort();
    const P4 = new Client('NoId');
    await P4.connect();
    P4.send({ type: 'create', name: 'NoId' });
    await P4.waitMsg(m => m.type === 'joined', 'host P4 joined');
    P4.send({ type: 'startGame' });
    await driveToHandEnd([P4]);
    check('P4 hand plays out normally with no player ID anywhere', !!P4.state.lastHand && P4.state.lastHand.tricks.reduce((a, b) => a + b, 0) === 13, P4.state.lastHand && P4.state.lastHand.tricks);
    if (P4.state.phase === 'handEnd') {
      P4.send({ type: 'nextHand' });
      await P4.waitFor(s => s.handNumber === 2, 'P4 next hand dealt');
    }
    await sleep(400);
    check('P4: state carries no record and no career line without a player ID', P4.state.you.stats === null && P4.state.players[P4.state.you.seat].career === null, P4.state.you.stats);
    const keysAfterP4 = Object.keys(JSON.parse(fs.readFileSync(STATS_TMP, 'utf8'))).sort();
    check('P4: the stats file gained no record from the ID-less player', JSON.stringify(keysAfterP4) === JSON.stringify(keysBeforeP4), { before: keysBeforeP4, after: keysAfterP4 });
    P4.close();

    // ============ EXPIRY: idle rooms are swept, connected rooms never are ============
    console.log('\nEXPIRY - idle room expiration under shortened windows');
    const XPORT = 3218;
    const XURL = `ws://127.0.0.1:${XPORT}`;
    const xserver = spawn('node', [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, PORT: String(XPORT), BOT_DELAY_MIN_MS: '15', BOT_DELAY_MAX_MS: '45', TRICK_PAUSE_MS: '50', ROOM_IDLE_LOBBY_MS: '2000', ROOM_IDLE_GAME_MS: '3500', ROOM_SWEEP_MS: '200', STATS_FILE: STATS_TMP + '.x' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    xserver.stderr.on('data', d => process.stderr.write('[xserver] ' + d));
    await new Promise(res => xserver.stdout.on('data', d => { if (String(d).includes('listening')) res(); }));
    try {
      // A lobby room with nobody connected expires after the lobby window.
      const X1 = new Client('XOne', XURL);
      await X1.connect();
      X1.send({ type: 'create', name: 'XOne' });
      const xJoined1 = await X1.waitMsg(m => m.type === 'joined', 'expiry host 1 joined');
      X1.close();
      await sleep(3200); // lobby window 2000 + sweep 200 + margin
      const X1b = new Client('XOne', XURL);
      await X1b.connect();
      X1b.send({ type: 'join', code: xJoined1.code, name: 'XOne', token: xJoined1.token });
      await X1b.waitMsg(m => m.type === 'error', 'expired lobby room refuses the rejoin');
      check('a disconnected lobby room expires and its code answers like a bad code', X1b.errors.some(e => e.includes('Room not found')), X1b.errors);
      X1b.close();
      // A room with a human connected never expires, even in the lobby.
      const X2 = new Client('XTwo', XURL);
      await X2.connect();
      X2.send({ type: 'create', name: 'XTwo' });
      const xJoined2 = await X2.waitMsg(m => m.type === 'joined', 'expiry host 2 joined');
      await sleep(3200); // well past the lobby window, socket open the whole time
      const X2b = new Client('XGuest', XURL);
      await X2b.connect();
      X2b.send({ type: 'join', code: xJoined2.code, name: 'XGuest' });
      await X2b.waitMsg(m => m.type === 'joined', 'guest joins the still living room');
      check('a room with a connected human does not expire past the window', !!X2b.joined && X2b.errors.length === 0, X2b.errors);
      X2.close(); X2b.close();
      // Activity resets the idle clock: leave and come back inside the
      // window, and the room outlives its original deadline.
      const X3 = new Client('XThree', XURL);
      await X3.connect();
      X3.send({ type: 'create', name: 'XThree' });
      const xJoined3 = await X3.waitMsg(m => m.type === 'joined', 'expiry host 3 joined');
      X3.close();
      await sleep(1300); // inside the 2000 lobby window
      const X3b = new Client('XThree', XURL);
      await X3b.connect();
      X3b.send({ type: 'join', code: xJoined3.code, name: 'XThree', token: xJoined3.token });
      const xRe3 = await X3b.waitMsg(m => m.type === 'joined', 'first rejoin inside the window');
      check('a rejoin inside the window reclaims the seat', xRe3.rejoined === true, xRe3);
      X3b.close();
      await sleep(1300); // 2600 since the first disconnect, 1300 since the last activity
      const X3c = new Client('XThree', XURL);
      await X3c.connect();
      X3c.send({ type: 'join', code: xJoined3.code, name: 'XThree', token: xJoined3.token });
      const xRe3c = await X3c.waitMsg(m => m.type === 'joined', 'second rejoin still lands');
      check('an active room (joins flowing) does not expire on the original deadline', xRe3c.rejoined === true, xRe3c);
      X3c.close();
      // An in-progress game with nobody connected expires after the game window.
      const X4 = new Client('XFour', XURL);
      await X4.connect();
      X4.send({ type: 'create', name: 'XFour' });
      const xJoined4 = await X4.waitMsg(m => m.type === 'joined', 'expiry host 4 joined');
      X4.send({ type: 'startGame' });
      await X4.waitFor(s => s.phase === 'bidding' || s.phase === 'playing', 'expiry game under way');
      X4.close();
      await sleep(5200); // game window 3500 + sweep + margin
      const X4b = new Client('XFour', XURL);
      await X4b.connect();
      X4b.send({ type: 'join', code: xJoined4.code, name: 'XFour', token: xJoined4.token });
      await X4b.waitMsg(m => m.type === 'error', 'expired game room refuses the rejoin');
      check('a disconnected in-progress game expires after the game window', X4b.errors.some(e => e.includes('Room not found')), X4b.errors);
      X4b.close();
    } finally { xserver.kill(); }

    // ============ STATS RESTART: the record survives a server restart ============
    console.log('\nSTATS RESTART - records reload from disk after the server restarts');
    await sleep(800); // flush the debounced store write
    const diskBeforeRestart = JSON.parse(fs.readFileSync(STATS_TMP, 'utf8'))['test-pat-0002'];
    check('the record is on disk before the restart', !!diskBeforeRestart && diskBeforeRestart.gamesPlayed >= 2 && diskBeforeRestart.booksWon > 0, diskBeforeRestart);
    server.kill();
    await sleep(600);
    const server2 = spawn('node', [path.join(__dirname, '..', 'server.js')], {
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server2.stderr.on('data', d => process.stderr.write('[server2] ' + d));
    try {
      await new Promise(res => server2.stdout.on('data', d => { if (String(d).includes('listening')) res(); }));
      const P5 = new Client('Pat');
      await P5.connect();
      P5.send({ type: 'create', name: 'Pat', playerId: 'test-pat-0002' });
      await P5.waitMsg(m => m.type === 'joined', 'P5 rejoined after restart');
      await P5.waitFor(s => !!s.you.stats, 'P5 record rides on state after restart');
      const stP5 = P5.state.you.stats;
      check('the record survived the restart intact (games, wins, hands, books)', !!stP5 && stP5.gamesPlayed === diskBeforeRestart.gamesPlayed && stP5.gamesWon === diskBeforeRestart.gamesWon && stP5.handsPlayed === diskBeforeRestart.handsPlayed && stP5.booksWon === diskBeforeRestart.booksWon && stP5.name === 'Pat', { live: stP5, disk: diskBeforeRestart });
      P5.close();
    } finally { server2.kill(); }
  } finally {
    server.kill();
  }

  console.log(`\n==== RESULT: ${passed} passed, ${failed} failed ====`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error('TEST CRASH', e); process.exit(1); });
