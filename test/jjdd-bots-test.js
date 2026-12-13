/*
 * jjdd-bots-test.js: the JJDD deuce choice and the bot judgment scenarios.
 *
 * Parts: both deuce orders in the engine (power, trick winner, sorting,
 * cuts, legal cards), solo and multiplayer settings validation, and bot
 * scenarios for partner play, Nil, trump discipline, sandbags, and leads.
 * How to run: node test/jjdd-bots-test.js from the app root.
 * The port can be moved with JJDD_BOTS_TEST_PORT when the default is busy.
 *
 * Module purpose: prove the table can play either deuce high with one engine
 * source, and that the bots make the plain good play in spots a person at
 * the table would notice. Strength over many deals lives in
 * bot-simulation.js. This file pins the individual decisions.
 * Flow: pure engine and bot checks first, then the real server on a local
 * port for the host settings protocol, with throwaway stats files.
 * Invariants: no production data, no network past localhost, and a bot
 * scenario only ever hands the bot its own cards plus public context.
 * Test location: this file.
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const G = require('../game');
const BOTS = require('../bots');
const TABLE = require('../lib/table-game');

const PORT = Number(process.env.JJDD_BOTS_TEST_PORT || 3379);
const SPADE = { jjdd: true, jjddDeuceHigh: 'spade' };
const DIAMOND = { jjdd: true, jjddDeuceHigh: 'diamond' };
const PLAIN = { jjdd: false };
let passed = 0;
let failed = 0;

/* Purpose: record one named check and keep going, so one miss shows all. */
function check(name, condition, extra) {
  if (condition) { passed += 1; console.log(`  PASS  ${name}`); }
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${extra === undefined ? '' : ` - got: ${JSON.stringify(extra)}`}`);
  }
}

/* Purpose: one card by suit and rank, or a joker by name. */
function card(suit, rank) {
  if (suit === 'BIG' || suit === 'LITTLE') {
    return { suit: 'J', rank: 0, joker: suit, id: suit, label: `${suit} Joker` };
  }
  return { suit, rank, id: `${suit}${rank}`, label: `${suit}${rank}` };
}

/* Purpose: a trick from seat and card pairs, in play order. */
function trick(...pairs) {
  return pairs.map(([playerIdx, c]) => ({ playerIdx, card: c }));
}

/*
 * Purpose: public context for a bot scenario. The default table still owes
 * books on both sides with nothing urgent, so a scenario tests judgment and
 * not endgame desperation. Overrides name only what the scenario changes.
 */
function context(overrides = {}) {
  return {
    seat: 0,
    bids: [0, 1, 2, 3].map(() => ({ kind: 'num', value: 2 })),
    books: [1, 1, 2, 1],
    scores: [0, 0],
    bags: [0, 0],
    playedTricks: [],
    handNumber: 2,
    ...overrides,
  };
}

/* Purpose: ask a bot at seat 0 for a card, with fixed randomness. */
function botCard(hand, plays, options = {}) {
  return BOTS.chooseCard(options.personality || 'steady', hand, plays,
    options.settings || PLAIN, options.spadesBroken !== false, 0,
    () => 0.99, options.context === undefined ? context() : options.context);
}

/* Purpose: every engine and bot check that needs no server. */
function pureChecks() {
  const big = card('BIG'); const little = card('LITTLE');
  const twoS = card('S', 2); const twoD = card('D', 2); const aceS = card('S', 14);

  console.log('JJDD deuce order, engine');
  check('spade high order is Big, Little, 2S, 2D, Ace',
    [big, little, twoS, twoD, aceS].map((c) => G.trumpPower(c, SPADE))
      .every((v, i, all) => i === 0 || all[i - 1] > v));
  check('diamond high order is Big, Little, 2D, 2S, Ace',
    [big, little, twoD, twoS, aceS].map((c) => G.trumpPower(c, DIAMOND))
      .every((v, i, all) => i === 0 || all[i - 1] > v));
  check('missing key keeps the original spade high order',
    G.trumpPower(twoS, { jjdd: true }) > G.trumpPower(twoD, { jjdd: true }));
  check('bad value keeps the original spade high order',
    G.jjddDeuceHigh({ jjdd: true, jjddDeuceHigh: 'heart' }) === 'spade');
  check('JJDD off leaves the 2 of Diamonds a plain diamond',
    G.effectiveSuit(twoD, PLAIN) === 'D' && G.trumpPower(twoS, PLAIN) === 2);

  const deuces = trick([0, twoS], [1, twoD], [2, aceS], [3, card('S', 13)]);
  check('spade high: 2S wins the deuce trick', G.trickWinner(deuces, SPADE) === 0);
  check('diamond high: 2D wins the same trick', G.trickWinner(deuces, DIAMOND) === 1);
  check('both orders keep the jokers over both deuces',
    [SPADE, DIAMOND].every((s) => G.trickWinner(
      trick([0, twoD], [1, twoS], [2, little], [3, card('S', 3)]), s) === 2));
  check('sort follows the spade choice',
    G.sortHand([aceS, twoD, twoS, little, big], SPADE).map((c) => c.id).join(',')
      === 'BIG,LITTLE,S2,D2,S14');
  check('sort follows the diamond choice',
    G.sortHand([aceS, twoS, twoD, little, big], DIAMOND).map((c) => c.id).join(',')
      === 'BIG,LITTLE,D2,S2,S14');
  const cut = trick([0, card('H', 14)], [1, twoS], [2, twoD], [3, card('H', 3)]);
  check('a deuce over a plain lead is a cut in both orders',
    G.isCutTrick(cut, SPADE) && G.isCutTrick(cut, DIAMOND));
  check('the cut winner follows the choice',
    G.trickWinner(cut, SPADE) === 1 && G.trickWinner(cut, DIAMOND) === 2);
  check('spades led, both deuces must follow',
    G.legalCards([twoD, card('H', 9)], trick([1, card('S', 7)]), DIAMOND, true)
      .map((c) => c.id).join(',') === 'D2');
  check('diamonds led, the 2 of Diamonds is not a diamond',
    G.legalCards([twoD, card('D', 9)], trick([1, card('D', 7)]), DIAMOND, true)
      .map((c) => c.id).join(',') === 'D9');
  check('unbroken spades keep both deuces out of the lead',
    G.legalCards([twoS, twoD, card('H', 9)], [], DIAMOND, false)
      .map((c) => c.id).join(',') === 'H9');

  console.log('JJDD deuce order, solo settings');
  check('solo default is spade', TABLE.sanitizeSettings({ jjdd: true }).jjddDeuceHigh === 'spade');
  check('solo keeps diamond',
    TABLE.sanitizeSettings({ jjdd: true, jjddDeuceHigh: 'diamond' }).jjddDeuceHigh === 'diamond');
  check('solo bad value falls back to spade',
    TABLE.sanitizeSettings({ jjdd: true, jjddDeuceHigh: 'club' }).jjddDeuceHigh === 'spade');
  check('solo old client without the key still deals',
    TABLE.createSession({ settings: { jjdd: true } }).settings.jjddDeuceHigh === 'spade');

  console.log('Bot judgment');
  check('partner winning with the Ace: duck low, keep the King',
    botCard([card('H', 13), card('H', 3), card('C', 9)],
      trick([2, card('H', 14)], [3, card('H', 5)])) === 'H3');
  check('third hand over a low partner lead: the Ace takes it',
    botCard([card('H', 14), card('H', 3), card('C', 9)],
      trick([2, card('H', 8)], [3, card('H', 5)])) === 'H14');
  check('last seat wins cheap: King over the Queen, Ace stays',
    botCard([card('H', 14), card('H', 13), card('C', 3)],
      trick([1, card('H', 12)], [2, card('H', 4)], [3, card('H', 6)])) === 'H13');
  check('second hand low: the partner still has to play',
    botCard([card('H', 14), card('H', 13), card('H', 3)],
      trick([3, card('H', 9)])) === 'H3');
  const nilBids = [{ kind: 'nil' }, { kind: 'num', value: 3 },
    { kind: 'num', value: 4 }, { kind: 'num', value: 3 }];
  check('own Nil: shed the highest card that still loses',
    botCard([card('H', 14), card('H', 12), card('H', 3)],
      trick([3, card('H', 13)]),
      { context: context({ bids: nilBids, books: [0, 1, 1, 1] }) }) === 'H12');
  check('partner Nil winning: cover over the partner, cheap',
    botCard([card('H', 14), card('H', 13), card('H', 3)],
      trick([2, card('H', 9)], [3, card('H', 4)]),
      { context: context({
        bids: [{ kind: 'num', value: 4 }, { kind: 'num', value: 3 },
          { kind: 'nil' }, { kind: 'num', value: 3 }],
        books: [1, 1, 0, 1],
      }) }) === 'H13');
  check('opponent Nil winning: nobody rescues them',
    botCard([card('H', 13), card('H', 3), card('C', 9)],
      trick([1, card('H', 9)], [2, card('H', 4)], [3, card('H', 5)]),
      { context: context({
        bids: [{ kind: 'num', value: 3 }, { kind: 'nil' },
          { kind: 'num', value: 3 }, { kind: 'num', value: 4 }],
        books: [1, 0, 1, 1],
      }) }) === 'H3');
  const lowTrick = trick([1, card('H', 9)], [2, card('H', 4)], [3, card('H', 5)]);
  check('trump waste refused: no Big Joker for a low plain trick',
    botCard([big, card('C', 3), card('C', 4), card('D', 5), card('D', 6), card('C', 7)],
      lowTrick, { settings: DIAMOND }) === 'D5'); // low, from the short suit
  check('a cheap cut is still taken last',
    botCard([big, card('S', 3), card('C', 4), card('D', 5), card('D', 6), card('C', 7)],
      lowTrick, { settings: DIAMOND }) === 'S3');
  const deuceTrick = trick([1, twoS], [2, card('S', 4)], [3, card('S', 5)]);
  check('diamond high bot: the 2 of Diamonds takes the 2 of Spades',
    botCard([twoD, card('S', 3), card('C', 9)], deuceTrick, { settings: DIAMOND }) === 'D2');
  check('spade high bot: the same deuce cannot win, so it stays',
    botCard([twoD, card('S', 3), card('C', 9)], deuceTrick, { settings: SPADE }) === 'S3');
  check('both bids home: duck the sandbag',
    botCard([card('H', 13), card('H', 3), card('C', 9)], lowTrick,
      { context: context({ books: [2, 2, 2, 2] }) }) === 'H3');
  const leadHand = [card('H', 14), card('H', 3), card('H', 4),
    card('C', 5), card('C', 6), card('D', 7)];
  check('Steady cashes the plain Ace', botCard(leadHand, []) === 'H14');
  check('Quiet Storm keeps the Ace late and leads low',
    botCard(leadHand, [], { personality: 'quiet' }) !== 'H14');
  check('no context, old caller: still a legal card',
    ['H13', 'H3'].includes(botCard([card('H', 13), card('H', 3), card('C', 9)],
      trick([3, card('H', 9)]), { context: null })));

  const lowHand = [card('S', 3), card('S', 5), card('H', 2), card('H', 4),
    card('H', 7), card('D', 3), card('D', 5), card('D', 8), card('C', 2),
    card('C', 4), card('C', 6), card('C', 9), card('H', 10)];
  check('a built Nil hand can bid Nil',
    BOTS.chooseBid('steady', lowHand, PLAIN, () => 0, context()).kind === 'nil');
  check('an Ace hand never bids Nil',
    BOTS.chooseBid('steady', [card('H', 14), ...lowHand.slice(1)], PLAIN,
      () => 0, context()).kind !== 'nil');
  check('no second Nil over a partner Nil',
    BOTS.chooseBid('steady', lowHand, PLAIN, () => 0, context({
      bids: [null, null, { kind: 'nil' }, null],
    })).kind !== 'nil');
  const strong = [card('S', 14), card('S', 13), card('S', 12), card('S', 9),
    card('S', 6), card('H', 14), card('H', 13), card('H', 4), card('D', 14),
    card('D', 5), card('C', 13), card('C', 7), card('C', 3)];
  check('Bold Talker bids at least what Quiet Storm bids',
    G.bidValue(BOTS.chooseBid('bold', strong, PLAIN, () => 0.5, context()))
      >= G.bidValue(BOTS.chooseBid('quiet', strong, PLAIN, () => 0.5, context())));
  check('a strong hand bids like it',
    G.bidValue(BOTS.chooseBid('steady', strong, PLAIN, () => 0.5, context())) >= 5);
}

/* Purpose: wait a few milliseconds between polls. */
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/*
 * Purpose: the multiplayer settings protocol on the real server.
 * A host creates a room, the default reads spade, diamond lands, a bad value
 * and a missing key change nothing, and a guest cannot move the choice.
 */
async function serverChecks() {
  let WebSocket;
  try {
    WebSocket = require('ws');
  } catch {
    console.log('  SKIP  server protocol (ws is not installed in this checkout)');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-jjdd-'));
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env, PORT: String(PORT),
      STATS_FILE: path.join(dir, 'records.json'),
      ACTIVITY_STATS_FILE: path.join(dir, 'activity.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const clients = [];
  /* Purpose: one socket with its latest state, the way the browser holds it. */
  function client() {
    const c = { state: null, joined: null, ws: new WebSocket(`ws://127.0.0.1:${PORT}`) };
    c.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'state') c.state = msg;
      if (msg.type === 'joined') c.joined = msg;
    });
    clients.push(c);
    return new Promise((resolve, reject) => {
      c.ws.on('open', () => resolve(c));
      c.ws.on('error', reject);
    });
  }
  /* Purpose: wait until a client state matches, or name what stuck. */
  async function waitFor(c, predicate, desc) {
    for (let i = 0; i < 500; i += 1) {
      if (c.state && predicate(c.state)) return c.state;
      await sleep(10);
    }
    throw new Error(`timeout waiting for ${desc}`);
  }
  try {
    for (let i = 0; i < 200; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/`);
        if (res.ok) break;
      } catch { await sleep(25); }
    }
    const host = await client();
    host.ws.send(JSON.stringify({ type: 'create', name: 'Host' }));
    await waitFor(host, (s) => s.phase === 'lobby', 'lobby');
    check('server room defaults to spade high',
      host.state.settings.jjddDeuceHigh === 'spade', host.state.settings);
    host.ws.send(JSON.stringify({ type: 'setSettings',
      settings: { jjdd: true, jjddDeuceHigh: 'diamond' } }));
    await waitFor(host, (s) => s.settings.jjddDeuceHigh === 'diamond', 'diamond lands');
    check('host diamond choice lands', host.state.settings.jjdd === true);
    host.ws.send(JSON.stringify({ type: 'setSettings',
      settings: { jjddDeuceHigh: 'heart' } }));
    await sleep(150);
    check('bad deuce value is refused, choice stands',
      host.state.settings.jjddDeuceHigh === 'diamond', host.state.settings);
    host.ws.send(JSON.stringify({ type: 'setSettings', settings: { blindBids: true } }));
    await waitFor(host, (s) => s.settings.blindBids === true, 'old client settings');
    check('missing key from an older client keeps the choice',
      host.state.settings.jjddDeuceHigh === 'diamond', host.state.settings);
    const guest = await client();
    guest.ws.send(JSON.stringify({ type: 'join', code: host.state.code, name: 'Guest' }));
    await waitFor(guest, (s) => s.phase === 'lobby', 'guest lobby');
    check('the whole table sees the choice', guest.state.settings.jjddDeuceHigh === 'diamond');
    guest.ws.send(JSON.stringify({ type: 'setSettings',
      settings: { jjddDeuceHigh: 'spade' } }));
    await sleep(150);
    check('a guest cannot move the deuce choice',
      host.state.settings.jjddDeuceHigh === 'diamond', host.state.settings);
  } finally {
    for (const c of clients) { try { c.ws.close(); } catch { /* already gone */ } }
    server.kill();
  }
}

/* Purpose: run everything and exit on the count, never on a hope. */
async function main() {
  pureChecks();
  console.log('JJDD deuce order, multiplayer server');
  await serverChecks();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
