/*
 * avatar-test.js: protocol tests for avatar choice in the multiplayer
 * rooms of 2 and a Possible.
 *
 * Parts: seating (chosen, duplicate, invalid, and missing looks across
 * four humans), token reconnect, lobby changes (free, taken, invalid),
 * bots taking the remaining cast without a name and face mismatch, a
 * non lobby change refused, and static checks that the classic page
 * carries the pickers and reads the server avatar.
 * How to run: node test/avatar-test.js from the app root. The port can
 * be moved with AVATAR_TEST_PORT when the default is busy. Exit code 0
 * means every check passed.
 *
 * Module purpose: prove the avatar contract on the real server. The
 * ids are exactly host, junebug, bertha, and peaches, in that fallback
 * order. A new seat keeps its look when it is free and otherwise gets
 * the first free look, never a refused join. A reconnect keeps the
 * seat look. setAvatar works in the lobby only and errors cleanly on
 * a taken or invalid ask. Bots take what the humans left.
 * Flow: spawn the real server.js with throwaway stats files and fast
 * timers, drive real WebSocket clients through four rooms, then read
 * the classic page for the picker wiring.
 * Invariants: no production data, no network past localhost, and no
 * dependence on the 3D table files, which read the same state fields.
 * Test location: this file. Classic rules stay covered by
 * e2e-test.js and the room protocol by multiplayer-table-test.js.
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

// A port of our own, beside e2e (3217), table integration (3347), and
// multiplayer table (3361), so suites never collide.
const PORT = Number(process.env.AVATAR_TEST_PORT || 3373);
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;
const FAST_MS = '5'; // bot and trick timers, fast enough to never wait
const STATE_TIMEOUT_MS = 10000;
const SERVER_UP_TRIES = 100;
const POLL_MS = 10;
const SEATS = 4;
// The contract, named once: exact ids in exact fallback order.
const AVATAR_IDS = ['host', 'junebug', 'bertha', 'peaches'];
const BOT_CAST_NAME_BY_AVATAR = { junebug: 'Uncle June Bug', bertha: 'Auntie Bertha', peaches: 'Cousin Peaches' };

let passed = 0;
let failed = 0;
const openClients = [];

/* Purpose: record one named check and keep going, so one miss shows all. */
function check(name, condition, extra) {
  if (condition) { passed += 1; console.log(`  PASS  ${name}`); }
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${extra === undefined ? '' : ` - got: ${JSON.stringify(extra)}`}`);
  }
}

/* Purpose: wait a few milliseconds between polls. */
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/* Purpose: the avatar of every seat, in seat order. */
function avatarsOf(state) { return state.players.map((p) => p.avatar); }

/* Purpose: true when every seat wears a real look and no look repeats. */
function allUniqueLooks(state) {
  const looks = avatarsOf(state);
  return looks.every((a) => AVATAR_IDS.includes(a)) && new Set(looks).size === looks.length;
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

  /* Purpose: wait until the latest state satisfies a predicate. */
  async waitFor(predicate, desc) {
    const started = Date.now();
    while (Date.now() - started < STATE_TIMEOUT_MS) {
      if (this.state && predicate(this.state)) return this.state;
      await sleep(POLL_MS);
    }
    const s = this.state;
    throw new Error(`timeout waiting for ${desc} (${this.name}); last phase=${s && s.phase} `
      + `avatars=${s && JSON.stringify(avatarsOf(s))}`);
  }

  /*
   * Purpose: wait for one message matching a predicate, searching only
   * from an inbox mark taken before the action, so an old error can
   * never satisfy a new wait.
   */
  async waitMessage(predicate, desc, since = 0) {
    const started = Date.now();
    while (Date.now() - started < STATE_TIMEOUT_MS) {
      const found = this.inbox.slice(since).find(predicate);
      if (found) return found;
      await sleep(POLL_MS);
    }
    throw new Error(`timeout waiting for message: ${desc} (${this.name})`);
  }

  /* Purpose: send a message that must be refused, and return the error. */
  async expectError(obj, desc) {
    const mark = this.inbox.length;
    this.send(obj);
    return this.waitMessage((m) => m.type === 'error', desc, mark);
  }

  /* Purpose: close the socket the way a dropped connection does. */
  close() { try { this.ws.close(); } catch { /* already gone */ } }
}

/*
 * Purpose: connect a client and create a fresh room. The avatar key is
 * only sent when the caller passes one, so missing and invalid asks
 * stay distinct on the wire.
 */
async function createRoom(name, avatar) {
  const client = new Client(name);
  await client.connect();
  const msg = { type: 'create', name };
  if (avatar !== undefined) msg.avatar = avatar;
  client.send(msg);
  const joined = await client.waitMessage((m) => m.type === 'joined', 'host joined');
  await client.waitFor((s) => s.phase === 'lobby', 'lobby state');
  return { client, code: joined.code };
}

/*
 * Purpose: connect a client and join a room by code. A token is the
 * reconnect path; the avatar key rides along only when passed.
 */
async function joinRoom(name, code, opts = {}) {
  const client = new Client(name);
  await client.connect();
  const msg = { type: 'join', code, name };
  if (opts.avatar !== undefined) msg.avatar = opts.avatar;
  if (opts.token) msg.token = opts.token;
  client.send(msg);
  await client.waitMessage((m) => m.type === 'joined', `${name} joined`);
  await client.waitFor((s) => s.code === code, `${name} first room state`);
  return client;
}

/* Purpose: start the real server with throwaway stats and fast timers. */
function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-avatar-'));
  const env = {
    ...process.env, PORT: String(PORT),
    STATS_FILE: path.join(dir, 'player-records.json'),
    ACTIVITY_STATS_FILE: path.join(dir, 'activity.json'),
    TABLE_BOT_DELAY_MS: FAST_MS, TABLE_TRICK_PAUSE_MS: FAST_MS,
    BOT_DELAY_MIN_MS: FAST_MS, BOT_DELAY_MAX_MS: FAST_MS,
    TRICK_PAUSE_MS: FAST_MS,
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
 * Purpose: four humans, every seating path in one room. The host takes
 * bertha, a duplicate bertha ask falls back to host (first free), an
 * invalid ask falls back to junebug, and an older client sending no
 * avatar at all takes peaches. Then a token reconnect asking for a
 * different look keeps its seat look, and once the game starts a
 * change is refused.
 */
async function fourHumansRoom() {
  console.log('\nFOUR HUMANS: SEATING, RECONNECT, NON LOBBY');
  const { client: ana, code } = await createRoom('Ana', 'bertha');
  check('create honors a free chosen look', ana.state.you.avatar === 'bertha', ana.state.you);
  check('state carries players[].avatar from the first seat',
    ana.state.players[0].avatar === 'bertha', ana.state.players[0]);

  const bo = await joinRoom('Bo', code, { avatar: 'bertha' });
  check('duplicate look joins anyway in the first free look',
    bo.state.you.avatar === 'host', bo.state.you);

  const cy = await joinRoom('Cy', code, { avatar: 'santa' });
  check('invalid look joins anyway in the first free look',
    cy.state.you.avatar === 'junebug', cy.state.you);

  const di = await joinRoom('Di', code);
  check('older client with no avatar gets the last free look',
    di.state.you.avatar === 'peaches', di.state.you);
  await ana.waitFor((s) => s.players.length === SEATS, 'host sees four seats');
  check('four humans, four unique real looks', allUniqueLooks(ana.state), avatarsOf(ana.state));
  check('seat looks land in contract order bertha, host, junebug, peaches',
    JSON.stringify(avatarsOf(ana.state)) === JSON.stringify(['bertha', 'host', 'junebug', 'peaches']),
    avatarsOf(ana.state));
  for (const c of [ana, bo, cy, di]) {
    check(`${c.name}: you.avatar matches the players list at that seat`,
      c.state.you.avatar === c.state.players[c.state.you.seat].avatar,
      { you: c.state.you.avatar, seat: c.state.you.seat });
  }

  // Reconnect: Cy drops and returns by token asking for peaches. The
  // seat, and its junebug look, are already Cy's; the ask is ignored.
  const cyToken = cy.joined.token;
  cy.close();
  await ana.waitFor((s) => s.players[2].connected === false, 'host sees Cy drop');
  const cyBack = await joinRoom('Cy', code, { token: cyToken, avatar: 'peaches' });
  check('token reconnect keeps the seat', cyBack.state.you.seat === 2, cyBack.state.you);
  check('token reconnect keeps the seat look, sent avatar ignored',
    cyBack.state.you.avatar === 'junebug', cyBack.state.you);

  const taken = await bo.expectError({ type: 'setAvatar', avatar: 'bertha' }, 'taken change refused');
  check('lobby change to a taken look errors clearly',
    /taken/.test(taken.message), taken);
  check('a refused taken change moves nobody',
    bo.state.you.avatar === 'host' && allUniqueLooks(bo.state), avatarsOf(bo.state));

  ana.send({ type: 'startGame' });
  await ana.waitFor((s) => s.phase === 'bidding', 'game starts');
  const late = await ana.expectError({ type: 'setAvatar', avatar: 'host' }, 'non lobby change refused');
  check('setAvatar during a game is refused with the lobby rule',
    /lobby/.test(late.message), late);
  check('looks hold still through the refused change',
    JSON.stringify(avatarsOf(ana.state)) === JSON.stringify(['bertha', 'host', 'junebug', 'peaches']),
    avatarsOf(ana.state));
}

/*
 * Purpose: lobby changes and bots in one room. A free change lands and
 * broadcasts, taken and invalid asks error without moving anyone, bots
 * take the remaining cast under matching names, and freeing a look by
 * removing a bot lets a human take it before the next bot seats.
 */
async function lobbyChangeAndBotsRoom() {
  console.log('\nLOBBY CHANGES AND BOT CAST');
  const { client: eve, code } = await createRoom('Eve', 'peaches');
  const flo = await joinRoom('Flo', code);
  check('second seat with no ask takes the first free look',
    flo.state.you.avatar === 'host', flo.state.you);

  eve.send({ type: 'setAvatar', avatar: 'junebug' });
  await eve.waitFor((s) => s.you.avatar === 'junebug', 'free lobby change lands');
  await flo.waitFor((s) => s.players[0].avatar === 'junebug', 'change broadcasts to the room');
  check('free lobby change lands and broadcasts', flo.state.players[0].avatar === 'junebug');

  const same = eve.inbox.length;
  eve.send({ type: 'setAvatar', avatar: 'junebug' });
  await eve.waitMessage((m) => m.type === 'state', 'same look rebroadcasts', same);
  check('asking for the look already worn is fine', eve.state.you.avatar === 'junebug');

  const taken = await flo.expectError({ type: 'setAvatar', avatar: 'junebug' }, 'taken refused');
  check('taken lobby change errors', /taken/.test(taken.message), taken);
  const junk = await flo.expectError({ type: 'setAvatar', avatar: 'HOST' }, 'wrong case refused');
  check('invalid lobby change errors (allowlist is exact)', /Pick a look/.test(junk.message), junk);
  const nonString = await flo.expectError({ type: 'setAvatar', avatar: 42 }, 'non string refused');
  check('non string lobby change errors', /Pick a look/.test(nonString.message), nonString);
  check('refused changes move nobody',
    JSON.stringify(avatarsOf(flo.state)) === JSON.stringify(['junebug', 'host']), avatarsOf(flo.state));

  eve.send({ type: 'addBot' });
  await eve.waitFor((s) => s.players.length === 3, 'first bot seats');
  eve.send({ type: 'addBot' });
  await eve.waitFor((s) => s.players.length === SEATS, 'second bot seats');
  check('bots take the remaining looks, all unique',
    allUniqueLooks(eve.state) && JSON.stringify(avatarsOf(eve.state))
      === JSON.stringify(['junebug', 'host', 'bertha', 'peaches']), avatarsOf(eve.state));
  check('bot names match the cast look they wear',
    eve.state.players[2].name === BOT_CAST_NAME_BY_AVATAR.bertha
      && eve.state.players[3].name === BOT_CAST_NAME_BY_AVATAR.peaches,
    eve.state.players.map((p) => p.name));

  // Free peaches, let Eve take it, and the next bot must wear junebug
  // under the junebug cast name. Uniqueness drives the casting.
  eve.send({ type: 'removeBot', playerId: eve.state.players[3].id });
  await eve.waitFor((s) => s.players.length === 3, 'bot leaves');
  eve.send({ type: 'setAvatar', avatar: 'peaches' });
  await eve.waitFor((s) => s.you.avatar === 'peaches', 'freed look is takeable');
  eve.send({ type: 'addBot' });
  await eve.waitFor((s) => s.players.length === SEATS, 'replacement bot seats');
  check('replacement bot wears the one free look under its cast name',
    eve.state.players[3].avatar === 'junebug'
      && eve.state.players[3].name === BOT_CAST_NAME_BY_AVATAR.junebug
      && allUniqueLooks(eve.state),
    eve.state.players.map((p) => `${p.name}:${p.avatar}`));
}

/*
 * Purpose: the mismatch guard. A human in the bertha look starts solo,
 * so no bot may answer to Auntie Bertha; the host look bot takes a
 * plain pool name and the other bots keep their cast names.
 */
async function soloBotsRoom() {
  console.log('\nSOLO START: NO FALSE CAST MISMATCH');
  const { client: gus } = await createRoom('Gus', 'bertha');
  gus.send({ type: 'startGame' });
  await gus.waitFor((s) => s.players.length === SEATS && s.phase !== 'lobby', 'bots fill and game starts');
  const bots = gus.state.players.filter((p) => p.isBot);
  check('solo table is four unique looks', allUniqueLooks(gus.state), avatarsOf(gus.state));
  check('no bot is called Auntie Bertha while a human wears bertha',
    bots.every((p) => p.name !== BOT_CAST_NAME_BY_AVATAR.bertha), bots.map((p) => p.name));
  check('cast named bots wear their own look',
    bots.every((p) => !Object.values(BOT_CAST_NAME_BY_AVATAR).includes(p.name)
      || BOT_CAST_NAME_BY_AVATAR[p.avatar] === p.name),
    bots.map((p) => `${p.name}:${p.avatar}`));
  check('the host look bot takes a plain pool name',
    bots.some((p) => p.avatar === 'host' && p.name === 'Deacon Earl'),
    bots.map((p) => `${p.name}:${p.avatar}`));
}

/*
 * Purpose: an invalid create ask and a human sitting under a cast
 * name. The host still seats in the first free look, and the junebug
 * bot takes a plain name rather than doubling Uncle June Bug.
 */
async function invalidCreateRoom() {
  console.log('\nINVALID CREATE AND A CAST NAMED HUMAN');
  const { client: hal } = await createRoom('Uncle June Bug', 'nope');
  check('invalid create look seats the first free look',
    hal.state.you.avatar === 'host', hal.state.you);
  hal.send({ type: 'addBot' });
  await hal.waitFor((s) => s.players.length === 2, 'bot seats');
  check('junebug bot does not double a cast name a human holds',
    hal.state.players[1].avatar === 'junebug' && hal.state.players[1].name !== 'Uncle June Bug',
    hal.state.players.map((p) => `${p.name}:${p.avatar}`));
}

/*
 * Purpose: static checks on the classic page. The pickers, the saved
 * preference key, the style labels, and medallions reading the server
 * avatar are wiring facts a socket test cannot see.
 */
function classicPageChecks() {
  console.log('\nCLASSIC PAGE WIRING');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('home and lobby pickers exist',
    html.includes('id="home-avatar-picker"') && html.includes('id="lobby-avatar-picker"'));
  check('preference persists under tap-avatar', html.includes("AVATAR_STORAGE_KEY = 'tap-avatar'"));
  check('labels name styles, not identities',
    ['Host style', 'June Bug style', 'Bertha style', 'Peaches style'].every((l) => html.includes(l)));
  check('lobby pick sends setAvatar', html.includes("send({ type: 'setAvatar', avatar })"));
  check('create and join carry the preferred look',
    html.includes("type: 'create', name: t.name, playerId: PLAYER_ID, avatar")
      && html.includes("type: 'join', code: t.code, name: t.name, token: t.token, playerId: PLAYER_ID, avatar"));
  check('medallions read the server avatar', html.includes('return cleanAvatar(p && p.avatar);'));
  check('no fixed seat casting copy remains',
    !html.includes('the cast is seated and ready') && !html.includes('the host seat'));
}

/* Purpose: run every room in order, then report one honest total. */
async function main() {
  const { child, dir } = startServer();
  try {
    await waitUp();
    await fourHumansRoom();
    await lobbyChangeAndBotsRoom();
    await soloBotsRoom();
    await invalidCreateRoom();
    classicPageChecks();
  } finally {
    for (const c of openClients) c.close();
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
