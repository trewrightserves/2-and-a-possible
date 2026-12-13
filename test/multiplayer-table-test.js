/*
 * multiplayer-table-test.js: protocol and seat rotation tests for the
 * multiplayer Table view of 2 and a Possible.
 *
 * Parts: independent rotation math, a four human room (hidden hands,
 * bidding, chat rules, a proven renege call out, token reconnect, solo
 * session isolation, hand finish), a mixed human and bot room (lobby
 * settings, addBot, removeBot, start), and static checks on the Table
 * view module when that file exists.
 * How to run: node test/multiplayer-table-test.js from the app root.
 * The port can be moved with MULTIPLAYER_TABLE_TEST_PORT when the
 * default is busy. Exit code 0 means every check passed.
 *
 * Module purpose: prove the Table view can be a second window onto the
 * classic multiplayer room, with no new server protocol. The view sits
 * each player at the bottom of their own screen, so the one fact it
 * adds is rotation: relative to the viewer, self is 0, the next seat
 * clockwise is left at 1, the partner is across at 2, and the last
 * seat is right at 3. Everything else (hands, bids, tricks, chat,
 * call outs, reconnect) must already work over the classic socket.
 * Flow: spawn the real server.js with throwaway stats files and fast
 * bot and trick timers, drive real WebSocket clients through two
 * rooms, touch the solo table API once to prove it cannot move a room,
 * then read the client files for the static same-socket checks.
 * Invariants: no production data, no network past localhost, no
 * dependence on unfinished UI exports. The rotation contract is
 * asserted independently here; the UI file is only inspected when it
 * exists, and only for wiring facts (same socket, no solo API).
 * Test location: this file. Classic rules stay covered by
 * e2e-test.js and the solo table by table-integration-test.js.
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const G = require('../game');

// A port of our own, so this suite can run beside e2e-test.js (3217)
// and table-integration-test.js (3347) without a collision.
const PORT = Number(process.env.MULTIPLAYER_TABLE_TEST_PORT || 3361);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;
// Five millisecond bots and a short trick pause keep a full hand fast
// while still leaving each broadcast its own turn on the wire.
const FAST_MS = '5';
const TRICK_PAUSE_MS = '25';
const STATE_TIMEOUT_MS = 10000;
const SERVER_UP_TRIES = 100;
const POLL_MS = 10;
const SETTLE_MS = 250; // long enough for a stray broadcast to land
const SEATS = 4;
const PARTNER_OFFSET = 2;
const HAND_SIZE = 13; // standard deck, no kitty
const PLAIN_BID = 3; // a legal bid for every seat, no Nil side effects
const RENEGE_PENALTY_BOOKS = 3;
const MAX_PLAYS_PER_HAND = 60; // 52 cards plus slack, then something is stuck
// The Table view seating contract, named once so checks read plainly.
const RELATIVE = { SELF: 0, LEFT: 1, PARTNER: 2, RIGHT: 3 };
const REACTION = '🔥'; // one of the server preset reactions

let passed = 0;
let failed = 0;
let skipped = 0;
const openClients = [];

/* Purpose: record one named check and keep going, so one miss shows all. */
function check(name, condition, extra) {
  if (condition) { passed += 1; console.log(`  PASS  ${name}`); }
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${extra === undefined ? '' : ` - got: ${JSON.stringify(extra)}`}`);
  }
}

/* Purpose: name a check that cannot run yet, without counting it. */
function skip(name, why) {
  skipped += 1;
  console.log(`  SKIP  ${name} (${why})`);
}

/* Purpose: wait a few milliseconds between polls. */
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/*
 * Purpose: the rotation contract itself. Given who is looking and an
 * absolute server seat, return where that seat sits on the viewer's
 * screen: 0 self, 1 left (the next seat to play), 2 partner across,
 * 3 right. The UI module must agree with this; the test keeps its own
 * copy so the protocol checks never depend on unfinished exports.
 */
function relativeSeat(viewer, seat) {
  return (seat - viewer + SEATS) % SEATS;
}

/* Purpose: the absolute seat a viewer sees at one relative position. */
function seatAt(viewer, relative) {
  return (viewer + relative) % SEATS;
}

/*
 * Purpose: collect the id of every card object anywhere inside a state
 * message. A card object carries suit, rank, id, and label. This is
 * the hidden hand proof: before any card is played, the only cards in
 * a player's whole state must be their own thirteen.
 */
function collectCardIds(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectCardIds(item, found);
  } else if (value && typeof value === 'object') {
    if (typeof value.suit === 'string' && typeof value.id === 'string'
      && typeof value.label === 'string' && 'rank' in value) {
      found.push(value.id);
    }
    for (const item of Object.values(value)) collectCardIds(item, found);
  }
  return found;
}

/* Purpose: compare two card id lists as sets, order aside. */
function sameIds(a, b) {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/*
 * Purpose: one human at the table. Holds the socket, every message
 * received, and the latest state, the way the browser client does.
 * Side effect: registers itself so cleanup can close every socket.
 */
class Client {
  /* Purpose: name the player and start with an empty inbox. */
  constructor(name) {
    this.name = name;
    this.inbox = [];
    this.state = null;
    this.joined = null;
    this.ws = null;
    openClients.push(this);
  }

  /* Purpose: open the socket and file every message that arrives. */
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WS_URL);
      this.ws.on('open', resolve);
      this.ws.on('error', (err) => reject(new Error(`socket error for ${this.name}: ${err.message}`)));
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        this.inbox.push(msg);
        if (msg.type === 'state') this.state = msg;
        if (msg.type === 'joined') this.joined = msg;
      });
    });
  }

  /* Purpose: send one protocol message, exactly as the browser does. */
  send(obj) { this.ws.send(JSON.stringify(obj)); }

  /* Purpose: how many state broadcasts this client has seen so far. */
  stateCount() { return this.inbox.filter((m) => m.type === 'state').length; }

  /*
   * Purpose: wait until the latest state satisfies a predicate.
   * The error names the last phase and turn, so a timeout says where
   * the room actually stuck instead of just giving up.
   */
  async waitFor(predicate, desc, timeoutMs = STATE_TIMEOUT_MS) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (this.state && predicate(this.state)) return this.state;
      await sleep(POLL_MS);
    }
    const s = this.state;
    throw new Error(`timeout waiting for ${desc} (${this.name}); last phase=${s && s.phase} `
      + `currentTurn=${s && s.currentTurn} bidTurn=${s && s.bidTurn} trick=${s && s.trick.length}`);
  }

  /*
   * Purpose: wait for one message matching a predicate, searching only
   * from an inbox mark taken before the action. That keeps an old
   * error or event from satisfying a new wait.
   */
  async waitMessage(predicate, desc, since = 0, timeoutMs = STATE_TIMEOUT_MS) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const found = this.inbox.slice(since).find(predicate);
      if (found) return found;
      await sleep(POLL_MS);
    }
    throw new Error(`timeout waiting for message: ${desc} (${this.name})`);
  }

  /* Purpose: close the socket the way a dropped connection does. */
  close() { try { this.ws.close(); } catch { /* already gone */ } }
}

/* Purpose: wait until every client holds a state matching a predicate. */
async function waitAll(clients, predicate, desc) {
  await Promise.all(clients.map((c) => c.waitFor(predicate, desc)));
}

/* Purpose: connect a client and create a fresh room as its host. */
async function createRoom(name) {
  const client = new Client(name);
  await client.connect();
  client.send({ type: 'create', name });
  const joined = await client.waitMessage((m) => m.type === 'joined', 'host joined');
  await client.waitFor((s) => s.phase === 'lobby', 'lobby state');
  return { client, code: joined.code };
}

/*
 * Purpose: connect a client and join a room by code. Passing a token
 * is the reconnect path: the server must hand back the same seat.
 */
async function joinRoom(name, code, token) {
  const client = new Client(name);
  await client.connect();
  const msg = { type: 'join', code, name };
  if (token) msg.token = token;
  client.send(msg);
  await client.waitMessage((m) => m.type === 'joined', `${name} joined`);
  await client.waitFor((s) => s.code === code, `${name} first room state`);
  return client;
}

/*
 * Purpose: pick a plain legal card that follows suit when able. With
 * Renege Call Outs on, the server offers the whole hand after a lead,
 * so clean play has to choose to follow rather than trust the list.
 */
function cleanCardId(state) {
  const legal = state.you.hand.filter((c) => state.you.legal.includes(c.id));
  if (!state.trick.length) return legal[0].id;
  const led = G.effectiveSuit(state.trick[0].card, state.settings);
  const following = legal.filter((c) => G.effectiveSuit(c, state.settings) === led);
  return (following[0] || legal[0]).id;
}

/*
 * Purpose: play one card for one seat and wait until the room shows
 * it. A fourth card completes the trick, so the proof there is the
 * handTricks panel growing, not the trick array.
 */
async function playCard(clients, seat, cardId) {
  const actor = clients[seat];
  const before = actor.state;
  const trickBefore = before.trick.length;
  const booksBefore = before.handTricks.length;
  actor.send({ type: 'playCard', cardId });
  if (trickBefore < SEATS - 1) {
    await clients[0].waitFor((s) => s.trick.length === trickBefore + 1,
      `seat ${seat} card on the table`);
  } else {
    await clients[0].waitFor((s) => s.handTricks.length === booksBefore + 1,
      'trick completes and is filed');
  }
}

/*
 * Purpose: bid a plain number for whoever owes a bid, until play
 * opens. Human rooms only; the mixed room bids by hand so the bot
 * turns can be watched.
 */
async function bidEveryone(clients) {
  for (let i = 0; i < SEATS + 1; i++) {
    const s = await clients[0].waitFor(
      (x) => x.phase === 'playing' || (x.phase === 'bidding' && x.bidTurn !== null),
      'a bid turn or the start of play');
    if (s.phase === 'playing') return;
    const seat = s.bidTurn;
    await clients[seat].waitFor((x) => x.bidTurn === seat, `seat ${seat} sees its bid turn`);
    clients[seat].send({ type: 'bid', bidKind: 'num', bidValue: PLAIN_BID });
    await clients[0].waitFor((x) => x.phase === 'playing' || x.bidTurn !== seat,
      `seat ${seat} bid lands`);
  }
  throw new Error('bidding never opened play');
}

/*
 * Purpose: plan one trick that contains a real, provable renege, when
 * the dealt cards allow one. The test can see all four hands because
 * it holds all four clients, so instead of hoping, it searches the
 * leader's legal leads for a suit some follower both holds and can
 * duck. Returns null when this trick offers no such lead, and the
 * caller plays the trick clean and tries again on the next one.
 */
function planRenegeTrick(clients, leader) {
  const leaderState = clients[leader].state;
  const settings = leaderState.settings;
  const followers = [1, 2, 3].map((step) => (leader + step) % SEATS);
  for (const leadId of leaderState.you.legal) {
    const lead = leaderState.you.hand.find((c) => c.id === leadId);
    const ledSuit = G.effectiveSuit(lead, settings);
    for (const seat of followers) {
      const hand = clients[seat].state.you.hand;
      const holdsLed = hand.some((c) => G.effectiveSuit(c, settings) === ledSuit);
      // Prefer a plain off suit card over a trump, so the renege reads
      // as a ducked suit and not as a cut anyone could argue about.
      const offSuit = hand.filter((c) => G.effectiveSuit(c, settings) !== ledSuit);
      const duck = offSuit.find((c) => !G.isTrump(c, settings)) || offSuit[0];
      if (holdsLed && duck) return { leadId, ledSuit, renegeSeat: seat, duckId: duck.id };
    }
  }
  return null;
}

/*
 * Purpose: play tricks until one contains the planned renege, then
 * stop with that book filed. Returns the renege facts the call out
 * checks need. A hand with no renege opportunity at all would need
 * every leader locked out of every follower suit for thirteen
 * tricks, so running out of tricks is reported as a failure with
 * the reason named, not hidden.
 */
async function playUntilRenege(clients) {
  for (let trick = 0; trick < HAND_SIZE; trick++) {
    const open = await clients[0].waitFor(
      (s) => s.phase === 'playing' && s.currentTurn !== null && s.trick.length === 0,
      'a fresh trick to lead');
    const leader = open.currentTurn;
    await waitAll(clients,
      (s) => s.currentTurn === leader && s.trick.length === 0,
      'every client synced before the lead');
    const plan = planRenegeTrick(clients, leader);
    await playCard(clients, leader, plan ? plan.leadId : clients[leader].state.you.legal[0]);
    for (const step of [1, 2, 3]) {
      const seat = (leader + step) % SEATS;
      await clients[seat].waitFor((s) => s.currentTurn === seat && s.you.legal.length > 0,
        `seat ${seat} to play`);
      const cardId = plan && seat === plan.renegeSeat
        ? plan.duckId : cleanCardId(clients[seat].state);
      await playCard(clients, seat, cardId);
    }
    if (plan) {
      const filed = clients[0].state.handTricks;
      return { ...plan, leader, trickN: filed[filed.length - 1].n };
    }
  }
  return null;
}

/* Purpose: play clean cards for every human seat until the hand scores. */
async function finishHand(clients) {
  for (let i = 0; i < MAX_PLAYS_PER_HAND; i++) {
    const s = await clients[0].waitFor(
      (x) => x.phase === 'handEnd' || x.phase === 'gameOver'
        || (x.phase === 'playing' && x.currentTurn !== null),
      'the next turn or the end of the hand');
    if (s.phase !== 'playing') return s;
    const seat = s.currentTurn;
    await clients[seat].waitFor((x) => x.currentTurn === seat && x.you.legal.length > 0,
      `seat ${seat} legal cards`);
    await playCard(clients, seat, cleanCardId(clients[seat].state));
  }
  throw new Error('hand never scored');
}

/*
 * Purpose: one solo table visitor with its own cookie jar, the same
 * shape table-integration-test.js uses. Only used to prove the solo
 * session and the multiplayer room cannot move each other.
 */
function soloVisitor() {
  let cookie = null;
  return {
    /* Purpose: fetch with this visitor's cookie, keeping any fresh one. */
    async fetch(route, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (cookie) headers.cookie = cookie;
      const res = await fetch(BASE + route, { ...options, headers });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return res;
    },
    /* Purpose: read this visitor's solo table state. */
    async state() {
      const res = await this.fetch('/table/api/state');
      return (await res.json()).state;
    },
    /* Purpose: post one solo table action and return the parsed body. */
    async post(route, body = {}) {
      const res = await this.fetch(route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return res.json();
    },
  };
}

/* Purpose: start the real server with throwaway stats and fast timers. */
function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-multiplayer-table-'));
  const env = {
    ...process.env, PORT: String(PORT),
    STATS_FILE: path.join(dir, 'player-records.json'),
    ACTIVITY_STATS_FILE: path.join(dir, 'activity.json'),
    TABLE_BOT_DELAY_MS: FAST_MS, TABLE_TRICK_PAUSE_MS: FAST_MS,
    BOT_DELAY_MIN_MS: FAST_MS, BOT_DELAY_MAX_MS: FAST_MS,
    TRICK_PAUSE_MS,
  };
  delete env.STATS_KEY;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => process.stderr.write(`server: ${d}`));
  return { child, dir };
}

/* Purpose: wait until the spawned server answers its health route. */
async function waitUp() {
  for (let i = 0; i < SERVER_UP_TRIES; i++) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch { /* not listening yet */ }
    await sleep(100);
  }
  throw new Error(`server on ${PORT} never came up`);
}

/*
 * Purpose: the rotation contract, checked as pure math before any
 * socket opens. Every viewer, every seat, and the facts the view
 * leans on: partner always across, play order always left first,
 * and rotation is a rearrangement, never a duplication.
 */
function rotationChecks() {
  console.log('\nROTATION MATH');
  const expected = {
    0: [0, 1, 2, 3], 1: [3, 0, 1, 2], 2: [2, 3, 0, 1], 3: [1, 2, 3, 0],
  };
  for (let viewer = 0; viewer < SEATS; viewer++) {
    const row = [0, 1, 2, 3].map((seat) => relativeSeat(viewer, seat));
    check(`viewer ${viewer}: seats 0 to 3 sit at ${expected[viewer].join(', ')}`,
      JSON.stringify(row) === JSON.stringify(expected[viewer]), row);
    check(`viewer ${viewer}: self at 0, next to play at left 1, partner across at 2, last at right 3`,
      relativeSeat(viewer, viewer) === RELATIVE.SELF
      && relativeSeat(viewer, seatAt(viewer, 1)) === RELATIVE.LEFT
      && relativeSeat(viewer, seatAt(viewer, PARTNER_OFFSET)) === RELATIVE.PARTNER
      && relativeSeat(viewer, seatAt(viewer, 3)) === RELATIVE.RIGHT);
    check(`viewer ${viewer}: rotation uses each screen seat exactly once`,
      new Set(row).size === SEATS);
  }
  check('partners see each other across, both ways',
    relativeSeat(0, 2) === RELATIVE.PARTNER && relativeSeat(2, 0) === RELATIVE.PARTNER
    && relativeSeat(1, 3) === RELATIVE.PARTNER && relativeSeat(3, 1) === RELATIVE.PARTNER);
  check('left and right mirror each other between opponents',
    relativeSeat(0, 1) === RELATIVE.LEFT && relativeSeat(1, 0) === RELATIVE.RIGHT
    && relativeSeat(2, 3) === RELATIVE.LEFT && relativeSeat(3, 2) === RELATIVE.RIGHT);
}

/*
 * Purpose: the four human room. One room carries most of the proof in
 * the order a real game meets it: seats and rotation, lobby chat,
 * hidden hands, bidding, closed chat and a reaction in play, a
 * planned and proven renege, a token reconnect, solo isolation, and
 * a finished hand with the host moving the room on.
 */
async function fourHumanRoom() {
  console.log('\nFOUR HUMANS, ONE ROOM');
  const names = ['Ada', 'Ben', 'Cora', 'Dee'];
  const { client: host, code } = await createRoom(names[0]);
  const clients = [host];
  for (const name of names.slice(1)) clients.push(await joinRoom(name, code));
  await waitAll(clients, (s) => s.players.length === SEATS, 'all four seated');

  check('every client is in the same room',
    clients.every((c) => c.state.code === code), code);
  clients.forEach((client, seat) => {
    check(`${names[seat]} holds seat ${seat} on team ${seat % 2}`,
      client.state.you.seat === seat && client.state.you.team === seat % 2,
      client.state.you);
  });
  clients.forEach((client, viewer) => {
    const s = client.state;
    const at = (relative) => s.players[seatAt(viewer, relative)];
    check(`viewer ${viewer} screen: ${at(0).name} bottom, ${at(1).name} left, `
      + `${at(2).name} across, ${at(3).name} right`,
    at(RELATIVE.SELF).name === names[viewer]
      && at(RELATIVE.PARTNER).team === s.you.team
      && at(RELATIVE.LEFT).team !== s.you.team
      && at(RELATIVE.RIGHT).team !== s.you.team
      && s.players.every((p) => relativeSeat(viewer, p.seat)
        === (p.seat - viewer + SEATS) % SEATS));
  });

  host.send({ type: 'setSettings', settings: { renegeCallOuts: true } });
  await waitAll(clients, (s) => s.settings.renegeCallOuts === true, 'renege rule on');
  host.send({ type: 'chat', text: 'Table talk before the deal' });
  await waitAll(clients,
    (s) => s.chat.some((m) => m.kind === 'chat' && m.text === 'Table talk before the deal'),
    'lobby chat reaches everyone');
  check('lobby chat is open and reaches all four clients',
    clients.every((c) => c.state.chatOpen === true));

  host.send({ type: 'startGame' });
  await waitAll(clients, (s) => s.phase === 'bidding' && s.you.hand.length === HAND_SIZE,
    'the deal');
  check('start deals thirteen cards to every human, no bots added',
    clients.every((c) => c.state.players.every((p) => !p.isBot && p.cardCount === HAND_SIZE)));
  const dealt = clients.flatMap((c) => c.state.you.hand.map((x) => x.id));
  check('the four hands are one unique deck',
    dealt.length === SEATS * HAND_SIZE && new Set(dealt).size === dealt.length);
  clients.forEach((client, seat) => {
    const s = client.state;
    check(`seat ${seat} players list carries counts, never hand or cards fields`,
      s.players.every((p) => !('hand' in p) && !('cards' in p) && typeof p.cardCount === 'number'));
    check(`seat ${seat} whole state contains only their own thirteen cards`,
      sameIds(collectCardIds(s), s.you.hand.map((c) => c.id)),
      collectCardIds(s).length);
  });

  await bidEveryone(clients);
  await waitAll(clients, (s) => s.phase === 'playing' && s.currentTurn !== null, 'play opens');
  check('every bid crossed the socket and is public at the table',
    clients.every((c) => c.state.players.every((p) => p.bid === String(PLAIN_BID))));
  check('the leader is offered legal cards, the rest are offered none',
    clients.filter((c) => c.state.you.legal.length > 0).length === 1
    && clients[clients[0].state.currentTurn].state.you.legal.length > 0);

  const chatMark = host.inbox.length;
  host.send({ type: 'chat', text: 'I have the ace' });
  const refusal = await host.waitMessage((m) => m.type === 'error', 'chat refusal', chatMark);
  check('free chat is closed during play, server side',
    /closed during play/i.test(refusal.message) && host.state.chatOpen === false, refusal);
  const fxMark = clients[3].inbox.length;
  clients[2].send({ type: 'reaction', emoji: REACTION });
  const fx = await clients[3].waitMessage((m) => m.type === 'reactionFx',
    'reaction event', fxMark);
  check('a preset reaction still flies during play, with its seat',
    fx.seat === 2 && fx.emoji === REACTION
    && relativeSeat(3, fx.seat) === RELATIVE.RIGHT, fx);

  console.log('\nRENEGE CALL OUT, PLANNED FROM THE REAL DEAL');
  const renege = await playUntilRenege(clients);
  check('a follower who held the led suit played off suit, and the book filed',
    renege !== null, 'no renege opportunity in thirteen tricks');
  if (!renege) throw new Error('cannot continue the room without the renege book');
  const book = clients[0].state.handTricks.find((t) => t.n === renege.trickN);
  check('call out panel data: book number, led suit, four public plays',
    book && book.ledSuit === renege.ledSuit && book.plays.length === SEATS
    && new Set(book.plays.map((p) => p.seat)).size === SEATS, book);
  check('panel data keeps the secret record secret',
    book.plays.every((p) => !('renege' in p) && !('heldCardLabel' in p)));
  check('the trick cards rotate per viewer: the renege card sits left of one screen, right of another',
    relativeSeat((renege.renegeSeat + 3) % SEATS, renege.renegeSeat) === RELATIVE.LEFT
    && relativeSeat((renege.renegeSeat + 1) % SEATS, renege.renegeSeat) === RELATIVE.RIGHT
    && relativeSeat((renege.renegeSeat + PARTNER_OFFSET) % SEATS, renege.renegeSeat) === RELATIVE.PARTNER);
  const accuserSeat = (renege.renegeSeat + 1) % SEATS; // always an opponent
  const resultMark = clients[0].inbox.length;
  clients[accuserSeat].send(
    { type: 'callOut', accusedSeat: renege.renegeSeat, trickN: renege.trickN });
  const result = await clients[0].waitMessage((m) => m.type === 'callOutResult',
    'call out adjudication', resultMark);
  await waitAll(clients, (s) => s.lastCallOut && s.lastCallOut.trickN === renege.trickN,
    'call out in every state');
  check('the call out is adjudicated proven, with the held card named',
    result.proven === true && result.accusedSeat === renege.renegeSeat
    && typeof result.heldCardLabel === 'string' && result.heldCardLabel.length > 0, result);
  check('the reneging team loses three books at scoring, the other team none',
    clients[0].state.bookAdjust[renege.renegeSeat % 2] === -RENEGE_PENALTY_BOOKS
    && clients[0].state.bookAdjust[accuserSeat % 2] === 0, clients[0].state.bookAdjust);
  check('the accusation is spent for the accusing team only',
    clients[0].state.accusations[accuserSeat % 2].used === true
    && clients[0].state.accusations[renege.renegeSeat % 2].used === false);

  console.log('\nRECONNECT WITH TOKEN');
  await clients[0].waitFor((s) => s.currentTurn !== null, 'next turn before the drop');
  const dropped = clients[2];
  const before = {
    seat: dropped.state.you.seat,
    hand: dropped.state.you.hand.map((c) => c.id),
    handNumber: dropped.state.handNumber,
    books: dropped.state.handTricks.length,
    playerId: dropped.joined.playerId,
    token: dropped.joined.token,
  };
  dropped.close();
  await host.waitFor((s) => s.players[2].connected === false, 'the room sees the drop');
  const back = await joinRoom(names[2], code, before.token);
  clients[2] = back;
  check('the token reclaims the same seat and player, mid hand',
    back.joined.rejoined === true && back.joined.playerId === before.playerId
    && back.state.you.seat === before.seat, back.joined);
  check('the reconnected state is the same hand: cards, books, rules, room',
    sameIds(back.state.you.hand.map((c) => c.id), before.hand)
    && back.state.handNumber === before.handNumber
    && back.state.handTricks.length === before.books
    && back.state.settings.renegeCallOuts === true
    && back.state.code === code && back.state.phase === 'playing');
  check('the reconnected screen still puts the partner across',
    back.state.players[seatAt(before.seat, RELATIVE.PARTNER)].name === names[0]);

  console.log('\nSOLO SESSION ISOLATION');
  const visitor = soloVisitor();
  const fresh = await visitor.state();
  check('room play created no solo state: a fresh visitor meets a lobby',
    fresh.phase === 'lobby' && fresh.handNumber === 0, fresh.phase);
  const roomBefore = {
    states: host.stateCount(),
    phase: host.state.phase,
    currentTurn: host.state.currentTurn,
    handNumber: host.state.handNumber,
    books: host.state.handTricks.length,
    hand: host.state.you.hand.map((c) => c.id),
    scores: host.state.scores.slice(),
  };
  const solo = (await visitor.post('/table/api/start', {})).state;
  check('the solo table deals its own game, with no room code',
    solo.handNumber === 1 && solo.code !== code, solo.handNumber);
  await sleep(SETTLE_MS);
  check('the solo start sent the room nothing and changed nothing in it',
    host.stateCount() === roomBefore.states
    && host.state.phase === roomBefore.phase
    && host.state.currentTurn === roomBefore.currentTurn
    && host.state.handNumber === roomBefore.handNumber
    && host.state.handTricks.length === roomBefore.books
    && sameIds(host.state.you.hand.map((c) => c.id), roomBefore.hand)
    && JSON.stringify(host.state.scores) === JSON.stringify(roomBefore.scores));

  console.log('\nHAND FINISH AND THE HOST MOVES ON');
  const scored = await finishHand(clients);
  check('the hand scores with thirteen filed books',
    scored.handTricks.length === HAND_SIZE
    && scored.lastHand.tricks.reduce((a, b) => a + b, 0) === HAND_SIZE,
    scored.lastHand && scored.lastHand.tricks);
  check('chat opens again once the hand is scored', scored.chatOpen === true);
  if (scored.phase === 'handEnd') {
    host.send({ type: 'nextHand' });
    await waitAll(clients, (s) => s.handNumber === 2 && s.phase === 'bidding',
      'hand two dealt');
    check('nextHand deals hand two to the same four seats, panel cleared',
      clients.every((c, seat) => c.state.you.seat === seat
        && c.state.you.hand.length === HAND_SIZE && c.state.handTricks.length === 0));
  } else {
    // Ten on the first hand ends the game on the spot. That is the
    // playAgain path, and it must return the same room to its lobby.
    host.send({ type: 'playAgain' });
    await waitAll(clients, (s) => s.phase === 'lobby', 'back to the lobby');
    check('playAgain returns the same four humans to the lobby',
      clients.every((c, seat) => c.state.you.seat === seat
        && c.state.players.length === SEATS && c.state.code === code));
    host.send({ type: 'startGame' });
    await waitAll(clients, (s) => s.phase === 'bidding' && s.handNumber === 1,
      'a fresh game in the same room');
    check('the same room starts a fresh game after playAgain',
      clients.every((c) => c.state.you.hand.length === HAND_SIZE));
  }
  clients.forEach((c) => c.close());
}

/*
 * Purpose: the mixed room. Two humans, lobby bot seating and
 * unseating, host only settings, then bots that bid and play on the
 * same protocol the Table view will render.
 */
async function mixedRoom() {
  console.log('\nMIXED HUMANS AND BOTS');
  const { client: host, code } = await createRoom('Host');
  const guest = await joinRoom('Guest', code);

  const mark = guest.inbox.length;
  guest.send({ type: 'setSettings', settings: { targetScore: 250 } });
  const refusal = await guest.waitMessage((m) => m.type === 'error',
    'non host settings refusal', mark);
  check('only the host changes House Rules', /only the host/i.test(refusal.message), refusal);
  host.send({ type: 'setSettings', settings: { targetScore: 350 } });
  await guest.waitFor((s) => s.settings.targetScore === 350, 'host settings land');
  check('host settings reach the whole lobby', guest.state.settings.targetScore === 350);

  host.send({ type: 'addBot' });
  await host.waitFor((s) => s.players.length === 3 && s.players[2].isBot, 'a bot seated');
  const botId = host.state.players[2].id;
  check('addBot seats a named bot with a personality',
    typeof host.state.players[2].name === 'string'
    && typeof host.state.players[2].personality === 'string', host.state.players[2]);
  host.send({ type: 'removeBot', playerId: botId });
  await host.waitFor((s) => s.players.length === 2, 'the bot unseated');
  check('removeBot frees the seat again', host.state.players.every((p) => !p.isBot));
  host.send({ type: 'addBot' });
  host.send({ type: 'addBot' });
  await waitAll([host, guest], (s) => s.players.length === SEATS, 'bots fill the table');
  check('two humans and two bots, partners across as always',
    host.state.players.filter((p) => p.isBot).length === 2
    && host.state.players[seatAt(0, RELATIVE.PARTNER)].isBot === true
    && guest.state.players[seatAt(1, RELATIVE.PARTNER)].isBot === true);

  host.send({ type: 'startGame' });
  await waitAll([host, guest], (s) => s.phase === 'bidding', 'mixed bidding opens');
  check('bot hands stay hidden: counts in the list, no cards in the state',
    [host, guest].every((c) => c.state.players.every((p) => !('hand' in p) && !('cards' in p))
      && sameIds(collectCardIds(c.state), c.state.you.hand.map((x) => x.id))));
  // Dealer is seat 0, so the guest bids first and the bots follow.
  await guest.waitFor((s) => s.bidTurn === 1, 'guest bids first');
  guest.send({ type: 'bid', bidKind: 'num', bidValue: PLAIN_BID });
  await host.waitFor((s) => s.bidTurn === 0, 'bots bid and the turn comes home');
  check('both bots bid over the same protocol, bids public',
    host.state.players[2].bid !== null && host.state.players[3].bid !== null,
    host.state.players.map((p) => p.bid));
  host.send({ type: 'bid', bidKind: 'num', bidValue: PLAIN_BID });
  await guest.waitFor((s) => s.phase === 'playing' && s.currentTurn === 1
    && s.you.legal.length > 0, 'guest leads');
  guest.send({ type: 'playCard', cardId: guest.state.you.legal[0] });
  await host.waitFor((s) => s.currentTurn === 0 && s.trick.length === 3,
    'both bots play into the trick');
  check('the trick holds guest, bot, bot in seat order',
    JSON.stringify(host.state.trick.map((t) => t.seat)) === '[1,2,3]',
    host.state.trick.map((t) => t.seat));
  check('on the host screen those cards sit left, across, right',
    JSON.stringify(host.state.trick.map((t) => relativeSeat(0, t.seat))) === '[1,2,3]'
    && JSON.stringify(host.state.trick.map((t) => relativeSeat(1, t.seat))) === '[0,1,2]');
  host.send({ type: 'playCard', cardId: cleanCardId(host.state) });
  await host.waitFor((s) => s.handTricks.length === 1 && s.lastTrick, 'the book files');
  check('a mixed trick completes with a named winner',
    typeof host.state.lastTrick.winnerSeat === 'number'
    && host.state.handTricks[0].plays.length === SEATS);
  host.close();
  guest.close();
}

/*
 * Purpose: lift the UI module's pure rotation functions out of its
 * source so they can run here. The module itself imports the 3D
 * scene, which needs a browser, but relativeSeat and rotateState are
 * plain math between the first export and the view factory. Returns
 * null when that shape is not there, so the caller can fail plainly.
 */
function extractPureRotation(view) {
  const start = view.indexOf('export function relativeSeat');
  const end = view.indexOf('export function createMultiplayerTable');
  if (start < 0 || end <= start) return null;
  const seatCount = view.match(/const SEAT_COUNT = \d+;/);
  const code = `${seatCount ? seatCount[0] : 'const SEAT_COUNT = 4;'}\n`
    + view.slice(start, end).replace(/^export /gm, '')
    + '\nreturn { relativeSeat, rotateState };';
  return new Function(code)();
}

/*
 * Purpose: static wiring checks for the Table view, run only when the
 * UI module exists. The view toggle must be client only: the classic
 * page loads the module, the module opens no socket of its own and
 * never calls the solo API, and actions ride the page send and state
 * stream that already carry the room. When the module is present its
 * real rotation functions also run against the contract above.
 */
function staticUiChecks() {
  console.log('\nTABLE VIEW WIRING (STATIC)');
  const root = path.join(__dirname, '..');
  const modulePath = path.join(root, 'public', 'table', 'js', 'multiplayer-view.js');
  const index = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  if (!fs.existsSync(modulePath)) {
    skip('multiplayer-view.js wiring', 'the UI module does not exist yet');
    return;
  }
  const view = fs.readFileSync(modulePath, 'utf8');
  check('the classic page references the multiplayer Table view',
    index.includes('multiplayer-view.js'));
  check('the classic page still owns one send and one state stream',
    /function send\s*\(/.test(index) && index.includes("msg.type === 'state'"));
  check('the Table view opens no socket of its own',
    !view.includes('new WebSocket'));
  check('the Table view never calls the solo table API',
    !view.includes('/table/api'));
  check('the Table view carries the rotation contract by name',
    view.includes('relativeSeat'));
  check('the Table view works through send and state, not a side channel',
    /\bsend\b/.test(view) && /\bstate\b/.test(view));
  check('the toggle joins nothing: the view sends no create or join',
    !/type:\s*'(create|join)'/.test(view));
  check('the classic page hands the view its own send and renders its own state',
    /createMultiplayerTable\([\s\S]{0,200}\bsend,/.test(index)
    && index.includes('mpTable.render(state)'));

  const ui = extractPureRotation(view);
  check('the UI pure rotation functions lift out and run', Boolean(ui));
  if (!ui) return;
  let agrees = true;
  for (let viewer = 0; viewer < SEATS; viewer++) {
    for (let seat = 0; seat < SEATS; seat++) {
      if (ui.relativeSeat(viewer, seat) !== relativeSeat(viewer, seat)) agrees = false;
    }
  }
  check('the UI relativeSeat matches the contract for all sixteen pairs', agrees);
  const names = ['Ada', 'Ben', 'Cora', 'Dee'];
  for (let viewer = 0; viewer < SEATS; viewer++) {
    const rotated = ui.rotateState({
      you: { seat: viewer },
      players: names.map((name, seat) => ({ name, seat })),
      trick: [{ seat: 1, card: { id: 'H9' } }, { seat: 2, card: { id: 'H12' } }],
      lastTrick: {
        plays: names.map((name, seat) => ({ seat, name })),
        winnerSeat: 3,
      },
    });
    check(`UI rotateState, viewer ${viewer}: self, left, partner, right, real seats kept`,
      JSON.stringify(rotated.byRelative.map((p) => p.name))
        === JSON.stringify([0, 1, 2, 3].map((r) => names[seatAt(viewer, r)]))
      && rotated.trick.every((p) => p.seat === relativeSeat(viewer, p.realSeat))
      && rotated.lastTrick.winnerSeat === relativeSeat(viewer, 3)
      && rotated.lastTrick.realWinnerSeat === 3,
      rotated.byRelative.map((p) => p && p.name));
  }
  const lobby = ui.rotateState({
    you: { seat: 1 },
    players: [{ name: 'Ada', seat: 0 }, { name: 'Ben', seat: 1 }],
    trick: [], lastTrick: null,
  });
  check('UI rotateState, partial lobby: empty screen seats stay empty',
    lobby.byRelative[RELATIVE.SELF].name === 'Ben'
    && lobby.byRelative[RELATIVE.RIGHT].name === 'Ada'
    && !lobby.byRelative[RELATIVE.LEFT] && !lobby.byRelative[RELATIVE.PARTNER]
    && lobby.lastTrick === null);
}

/* Purpose: run every part, clean up whatever happened, exit honestly. */
async function main() {
  rotationChecks();
  const { child, dir } = startServer();
  try {
    await waitUp();
    await fourHumanRoom();
    await mixedRoom();
  } finally {
    openClients.forEach((c) => c.close());
    child.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  staticUiChecks();
  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
