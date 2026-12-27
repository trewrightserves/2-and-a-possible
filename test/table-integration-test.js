/*
 * table-integration-test.js: the Solo Table Preview inside the real server.
 *
 * Parts: classic page and socket checks, table page and asset checks,
 * per visitor session isolation, hidden bot hands, one full hand played
 * through the HTTP API, security refusals, and session expiry.
 * How to run: node test/table-integration-test.js from the app root.
 *
 * Module purpose: prove the optional solo table can ship beside the
 * classic multiplayer game without moving it. The real server.js runs
 * with throwaway stats files and fast table timers.
 * Flow: spawn the server, drive two cookie jars and one classic socket,
 * then spawn a second short lived server only for the expiry check.
 * Invariants: no production data, no network past localhost, and test
 * hooks are switched on in the environment on purpose to prove the
 * integrated table still has no scenario route at all.
 * Test location: this file. Classic rules stay covered by e2e-test.js.
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const PORT = 3347;
const EXPIRY_PORT = 3348;
const BASE = `http://127.0.0.1:${PORT}`;
// Bot timers at five milliseconds play a whole hand in about a second.
const FAST_MS = '5';
const HAND_TIMEOUT_MS = 30000;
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

/* Purpose: wait a few milliseconds between polls. */
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/* Purpose: start the real server with throwaway stats and fast timers.
 * Returns the child plus its temp folder, so stats files can be read back. */
function startServer(port, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-table-'));
  const env = {
    ...process.env, PORT: String(port),
    STATS_FILE: path.join(dir, 'player-records.json'),
    ACTIVITY_STATS_FILE: path.join(dir, 'activity.json'),
    TABLE_BOT_DELAY_MS: FAST_MS, TABLE_TRICK_PAUSE_MS: FAST_MS,
    BOT_DELAY_MIN_MS: FAST_MS, BOT_DELAY_MAX_MS: FAST_MS, TRICK_PAUSE_MS: FAST_MS,
    ENABLE_TEST_HOOKS: '1', ...extraEnv,
  };
  delete env.STATS_KEY;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => process.stderr.write(`server: ${d}`));
  return { child, dir };
}

/* Purpose: wait until a spawned server answers its classic health route. */
async function waitUp(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch { /* not listening yet */ }
    await sleep(100);
  }
  throw new Error(`server on ${port} never came up`);
}

/* Purpose: one visitor with its own cookie jar, the way a browser behaves. */
function visitor(base = BASE) {
  let cookie = null;
  return {
    get cookie() { return cookie; },
    /* Purpose: fetch with this visitor's cookie, keeping any fresh one. */
    async fetch(route, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (cookie) headers.cookie = cookie;
      const res = await fetch(base + route, { ...options, headers, redirect: 'manual' });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return res;
    },
    /* Purpose: post one JSON action and return status plus parsed body. */
    async post(route, body = {}) {
      const res = await this.fetch(route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    },
    /* Purpose: read this visitor's table state. */
    async state() {
      const res = await this.fetch('/table/api/state');
      return (await res.json()).state;
    },
  };
}

/* Purpose: play the human seat plainly until the hand scores. The server
 * and engine judge every bid and card; this driver only picks legal moves
 * the state itself offers, so a finished hand proves the real flow. */
async function playFullHand(person) {
  const started = Date.now();
  let state = await person.state();
  while (Date.now() - started < HAND_TIMEOUT_MS) {
    if (state.phase === 'handEnd' || state.phase === 'gameOver') return state;
    if (state.phase === 'bidding' && state.bidTurn === 0) {
      state = (await person.post('/table/api/bid', { bidKind: 'possible' })).data.state;
    } else if (state.phase === 'playing' && state.currentTurn === 0) {
      state = (await person.post('/table/api/play', { cardId: state.legalIds[0] })).data.state;
    } else if (state.phase === 'blind' && state.blindDecision === 'pending') {
      state = (await person.post('/table/api/blind', { action: 'look' })).data.state;
    } else if (state.phase === 'kitty' && state.kittyWinnerIdx === 0) {
      const need = state.settings.kitty === 'dealer' ? 0 : 4;
      const ids = state.yourHand.slice(0, need).map((c) => c.id);
      state = (await person.post('/table/api/kitty', { cardIds: ids })).data.state;
    } else {
      await sleep(15);
      state = await person.state();
    }
  }
  throw new Error(`hand never scored, stuck in ${state.phase}`);
}

/* Purpose: prove the classic socket still creates a room beside the table. */
function classicSocketCheck() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const timer = setTimeout(() => reject(new Error('classic socket timed out')), 5000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'create', name: 'Table Test' })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'joined') {
        clearTimeout(timer);
        ws.close();
        resolve(msg);
      }
    });
    ws.on('error', reject);
  });
}

/* Purpose: run every check, then report and exit with the honest code. */
async function main() {
  const { child, dir } = startServer(PORT);
  try {
    await waitUp(PORT);
    console.log('\nTABLE IS THE FRONT DOOR, CLASSIC AT /classic');
    const root = await fetch(`${BASE}/`, { redirect: 'manual' });
    check('root redirects to the table',
      root.status === 302 && root.headers.get('location') === '/table/');
    const classic = await (await fetch(`${BASE}/classic`)).text();
    check('classic home serves create and join',
      classic.includes('Create a Room') && classic.includes('Join Room'));
    check('classic home links the Solo Table Preview',
      classic.includes('href="/table/"') && classic.includes('Solo Table Preview'));
    // The Classic boost (Dec 26 2026) shares ONE deck with the table:
    // the 2D card painter loads eagerly so Classic deals painted
    // faces, and CSS names the shared back asset. The heavy 3D stack
    // (three, the scene, the multiplayer view) still loads only on
    // the Table view tap, which is the invariant that matters here.
    check('classic home shares only the card painter, 3D table stays lazy',
      !classic.includes('three.module') && !classic.includes('/table/js/scene.js')
      && classic.includes("import('/table/js/cards.js')")
      && classic.includes("await import('/table/js/multiplayer-view.js')")
      && !classic.includes('<script src="/table/'));
    const health = await (await fetch(`${BASE}/health`)).json();
    check('classic health still answers', health.ok === true, health);
    check('stats page stays closed without its key',
      (await fetch(`${BASE}/stats`)).status === 404);
    const joined = await classicSocketCheck();
    check('classic WebSocket still creates a room', /^[A-Z]{4}$/.test(joined.code), joined.code);

    console.log('\nTABLE PAGE AND ASSETS');
    const bare = await fetch(`${BASE}/table`, { redirect: 'manual' });
    check('bare /table redirects to /table/',
      bare.status === 302 && bare.headers.get('location') === '/table/');
    const pageRes = await fetch(`${BASE}/table/`);
    const page = await pageRes.text();
    check('table page is labeled Solo Table Preview',
      pageRes.status === 200 && page.includes('Solo Table Preview'));
    check('WebGL fallback keeps the DOM table and links classic',
      page.includes('scene-fallback') && page.includes('Go to classic'));
    const appJs = await (await fetch(`${BASE}/table/js/app.js`)).text();
    check('client falls back when WebGL cannot start',
      appJs.includes('emptyTableView') && appJs.includes('showSceneFallback(true)'));
    check('solo client points multiplayer to rooms', appJs.includes('join a room and tap Table view'));
    check('table page loads the shared music player',
      page.includes('/music-player.js'));
    check('solo client drives the music player modes',
      appJs.includes('window.MusicPlayer.setMode'));
    check('table page loads the shared sound prompt after the music player',
      page.includes('/sound-prompt.js') &&
      page.indexOf('/music-player.js') < page.indexOf('/sound-prompt.js'));
    check('solo client wires its effects to the shared sound choice',
      appJs.includes('tap-sound-choice') && appJs.includes('TapSoundGate'));
    const promptRes = await fetch(`${BASE}/sound-prompt.js`);
    check('the sound prompt script serves', promptRes.status === 200);
    await promptRes.arrayBuffer();
    const sceneJs = fs.readFileSync(
      path.join(__dirname, '..', 'public', 'table', 'js', 'scene.js'), 'utf8');
    const cardsJs = fs.readFileSync(
      path.join(__dirname, '..', 'public', 'table', 'js', 'cards.js'), 'utf8');
    // Pending manifest slots name future art the loader never fetches,
    // so only installed and plain referenced files must resolve.
    const pending = new Set([...sceneJs
      .matchAll(/file: '([A-Za-z0-9._-]+\.webp)', installed: false/g)]
      .map((m) => m[1]));
    const assets = [...new Set([...(sceneJs + cardsJs)
      .matchAll(/'([A-Za-z0-9._-]+\.webp)'/g)].map((m) => m[1]))]
      .filter((name) => !pending.has(name));
    let assetsOk = assets.length >= 17;
    for (const name of assets) {
      const res = await fetch(`${BASE}/table/assets/${name}`);
      if (res.status !== 200 || !String(res.headers.get('cache-control')).includes('max-age=86400')) {
        assetsOk = false;
      }
      await res.arrayBuffer();
    }
    check(`all ${assets.length} referenced table assets resolve with cache headers`, assetsOk, assets);
    for (const route of ['/table/style.css', '/table/js/scene.js', '/table/js/cards.js',
      '/table/js/sound.js', '/table/vendor/three.module.min.js']) {
      check(`${route} resolves`, (await fetch(BASE + route)).status === 200);
    }
    const vendor = await fetch(`${BASE}/table/vendor/three.module.min.js`);
    check('vendored code is immutable cached',
      String(vendor.headers.get('cache-control')).includes('immutable'));
    await vendor.arrayBuffer();

    console.log('\nSECURITY REFUSALS');
    for (const route of ['/table/..%2fserver.js', '/table/%2e%2e%2fserver.js',
      '/table/js/..%2f..%2f..%2fserver.js', '/table/table-server.js',
      '/table/assets/..%2findex.html.bak']) {
      const res = await fetch(BASE + route);
      check(`traversal refused: ${route}`, res.status === 404, res.status);
      await res.text();
    }
    const probe = visitor();
    check('test scenario route does not exist, hooks env or not',
      (await probe.post('/table/api/test/scenario', { name: 'turn13' })).status === 404);
    const big = await probe.fetch('/table/api/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: {}, pad: 'x'.repeat(20000) }),
    });
    check('oversize body is a clean 413', big.status === 413, big.status);
    const garbled = await probe.fetch('/table/api/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope',
    });
    check('garbled JSON is a clean 400', garbled.status === 400, garbled.status);
    const cross = await probe.fetch('/table/api/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: 'https://elsewhere.example' },
      body: '{}',
    });
    check('cross site action is refused', cross.status === 403, cross.status);

    console.log('\nPER VISITOR SESSIONS');
    const ada = visitor();
    const ben = visitor();
    const adaStart = await ada.post('/table/api/start', {});
    check('first visitor gets a dealt table and a cookie',
      adaStart.status === 200 && adaStart.data.state.handNumber === 1 && Boolean(ada.cookie));
    const benState = await ben.state();
    check('second visitor still has a fresh lobby',
      benState.phase === 'lobby' && benState.handNumber === 0, benState.phase);
    check('visitors hold different session cookies', ada.cookie !== ben.cookie);
    const cookieProbe = await fetch(`${BASE}/table/api/state`);
    const setCookie = cookieProbe.headers.get('set-cookie') || '';
    check('cookie is HttpOnly, SameSite Lax, table scoped, expiring',
      setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Lax')
      && setCookie.includes('Path=/table') && setCookie.includes('Max-Age='));
    await cookieProbe.json();
    const adaState = await ada.state();
    check('first table kept its own hand', adaState.handNumber === 1);
    check('public state has no hands field', !('hands' in adaState));
    check('bot seats publish counts, never cards',
      adaState.players.every((p) => !('hand' in p) && !('cards' in p))
      && adaState.players.slice(1).every((p) => p.cardCount === 13));
    check('only the human 13 cards are in the state',
      adaState.yourHand.length === 13 && adaState.trick.length === 0
      && (JSON.stringify(adaState).match(/"suit":/g) || []).length === 13);
    const benStart = await ben.post('/table/api/start',
      { settings: { jjdd: true, kitty: 'dealer', targetScore: 350 } });
    check('second visitor runs different House Rules alone',
      benStart.data.state.settings.jjdd === true
      && (await ada.state()).settings.jjdd === false);

    console.log('\nFULL HAND THROUGH THE API');
    const scored = await playFullHand(ada);
    check('a complete solo hand scores',
      ['handEnd', 'gameOver'].includes(scored.phase) && Boolean(scored.lastHand), scored.phase);
    check('thirteen books, no more, no less',
      scored.lastHand.books.reduce((a, b) => a + b, 0) === 13, scored.lastHand.books);
    check('the other visitor was not moved by that hand',
      (await ben.state()).settings.targetScore === 350);
    if (scored.phase === 'handEnd') {
      const next = await ada.post('/table/api/next-hand', {});
      check('next hand deals', next.status === 200 && next.data.state.handNumber === 2);
    } else {
      check('game over hand still carries its winner', scored.winnerTeam !== null);
    }
    check('no career record file was written by solo play',
      !fs.existsSync(path.join(dir, 'player-records.json')));
    const activity = JSON.parse(fs.readFileSync(path.join(dir, 'activity.json'), 'utf8'));
    const totals = Object.values(activity)
      .reduce((sum, day) => sum + (day.gamesStarted || 0) + (day.gamesCompleted || 0), 0);
    check('solo play never counts as classic activity', totals === 0, activity);
  } finally {
    child.kill('SIGTERM');
  }

  console.log('\nSESSION EXPIRY');
  const short = startServer(EXPIRY_PORT, { TABLE_SESSION_IDLE_MS: '60' });
  try {
    await waitUp(EXPIRY_PORT);
    const person = visitor(`http://127.0.0.1:${EXPIRY_PORT}`);
    await person.post('/table/api/start', {});
    const firstCookie = person.cookie;
    await sleep(120);
    const after = await person.state();
    check('an idle table expires and a fresh lobby takes its place',
      after.phase === 'lobby' && after.handNumber === 0, after.phase);
    check('expiry issues a new session cookie', person.cookie !== firstCookie);
  } finally {
    short.child.kill('SIGTERM');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
