/*
 * table-server.js: the Solo Table Preview routes for 2 and a Possible.
 *
 * Parts: per visitor cookie sessions with expiry and caps, bot pacing
 * timers, a small JSON API under /table/api/, and safe static files under
 * /table/. The classic multiplayer game keeps /, its sockets, rooms, chat,
 * and records in server.js, and this module never touches any of them.
 * How to run: node server.js, then open /table/. Classic stays the default.
 * How to test: node test/table-integration-test.js.
 *
 * Module purpose: give each visitor one private solo table against the
 * bots, using lib/table-game.js and the real game.js and bots.js rules.
 * Flow: the page loads only on /table/, the browser polls its own session
 * state, posts human actions, and one timer per session paces one bot move
 * or one trick pause at a time so moves can never stack up.
 * Invariants: sessions live in memory only, so no file ever holds hidden
 * bot hands and a deploy simply deals fresh tables. Public state comes
 * only from table-game publicState, which hides bot cards. There are no
 * test hooks, scenarios, accounts, stats writes, or record writes here.
 * Session count, idle time, body size, and request rate are all bounded,
 * because one Railway replica also carries the classic rooms.
 * Test location: test/table-integration-test.js.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const T = require('./lib/table-game.js');

const TABLE_VERSION = 'v6-solo-preview';
const TABLE_DIR = path.join(__dirname, 'public', 'table');
const COOKIE_NAME = 'tap_table';
// Thirty two random bytes is far past guessing, and the hex shape lets the
// server refuse a malformed cookie without looking anything up.
const SESSION_ID_BYTES = 32;
const SESSION_ID_PATTERN = /^[a-f0-9]{64}$/;
// Two idle hours covers a long match with breaks. The cookie carries the
// same window, so browser and server forget the table together.
const SESSION_IDLE_MS = Number(process.env.TABLE_SESSION_IDLE_MS) || 2 * 60 * 60 * 1000;
const SWEEP_MS = 5 * 60 * 1000;
// Memory bounds for the one replica. A session is a few kilobytes of cards
// and history, so 500 tables stay small beside the classic rooms, and 20
// per address stops one visitor from holding the whole room.
const MAX_SESSIONS = Number(process.env.TABLE_MAX_SESSIONS) || 500;
const MAX_SESSIONS_PER_IP = 20;
// A table has rhythm: think a beat, play, let the book land, then collect
// it. Trick pauses cover the whole client beat in scene.js: one poll, the
// fourth card easing in, the readable hold, then the rake. The environment
// overrides are table named on purpose, so classic bot timing in server.js
// can never retime this table by accident.
const PACE_DELAYS = Object.freeze({
  relaxed: { bot: 950, trick: 2300 },
  table: { bot: 650, trick: 2100 },
  fast: { bot: 300, trick: 1800 },
});
const BOT_DELAY_OVERRIDE = process.env.TABLE_BOT_DELAY_MS
  ? Number(process.env.TABLE_BOT_DELAY_MS) : null;
const TRICK_PAUSE_OVERRIDE = process.env.TABLE_TRICK_PAUSE_MS
  ? Number(process.env.TABLE_TRICK_PAUSE_MS) : null;
// A little human variation keeps three bots from marching in lockstep.
const BOT_JITTER_MS = 180;
// Human actions are a settings object or a few card ids. Sixteen kibibytes
// is far more than any real action and small enough to refuse abuse cheaply.
const MAX_BODY_BYTES = 16 * 1024;
// Rate bounds per session per minute. The page polls about 214 times a
// minute, so reads allow several tabs on one cookie. Real actions are a
// bid or a card, so 240 a minute is generous and still stops a hammer.
const RATE_WINDOW_MS = 60 * 1000;
const MAX_READS_PER_WINDOW = 1500;
const MAX_ACTIONS_PER_WINDOW = 240;
// Cache policy: vendored code is pinned, painted assets change rarely, and
// the page plus its own scripts must always revalidate so a phone never
// plays yesterday's table. ETags make revalidation cheap.
const VENDOR_CACHE = 'public, max-age=604800, immutable';
const ASSET_CACHE = 'public, max-age=86400';
const APP_CACHE = 'no-cache';
// Only the kinds of file the table page actually ships may be served.
const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.webp': 'image/webp',
});

// Session id to entry. An entry is { session, timer, lastSeen, ip, reads,
// actions, windowStart }. The timer belongs to the entry, never the module,
// so two visitors can never pace or cancel each other's bots.
const sessions = new Map();

/* Purpose: name the visitor address behind the Railway proxy, for caps
 * only. The first forwarded address is the client; direct local runs fall
 * back to the socket address. */
function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket.remoteAddress || 'unknown';
}

/* Purpose: read this table's cookie from the request, or null. Other
 * cookies are ignored, and a malformed value reads as no cookie at all. */
function cookieSessionId(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== COOKIE_NAME) continue;
    const value = part.slice(eq + 1).trim();
    return SESSION_ID_PATTERN.test(value) ? value : null;
  }
  return null;
}

/* Purpose: build the Set-Cookie line. HttpOnly keeps the id out of page
 * scripts, SameSite Lax keeps other sites from posting moves, Path scopes
 * it to the table, and Secure rides along whenever the visit is HTTPS. */
function sessionCookie(req, id) {
  const https = req.socket.encrypted
    || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const bits = [`${COOKIE_NAME}=${id}`, 'Path=/table', 'HttpOnly', 'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_IDLE_MS / 1000)}`];
  if (https) bits.push('Secure');
  return bits.join('; ');
}

/* Purpose: stop one entry's timer and forget it. */
function dropSession(id) {
  const entry = sessions.get(id);
  if (entry && entry.timer) clearTimeout(entry.timer);
  sessions.delete(id);
}

/* Purpose: forget every table idle past the window. Runs on a slow sweep
 * and before a new table is made, so memory stays bounded either way. */
function purgeExpired(now) {
  for (const [id, entry] of sessions) {
    if (now - entry.lastSeen >= SESSION_IDLE_MS) dropSession(id);
  }
}

/* Purpose: find the visitor's table, or make one inside the caps. Returns
 * { id, entry, fresh }, or { error } when this address already holds its
 * share. At the global cap the least recently seen table gives up its seat,
 * because a live visitor matters more than a table nobody is watching. */
function sessionFor(req) {
  const now = Date.now();
  const id = cookieSessionId(req);
  const existing = id ? sessions.get(id) : null;
  if (existing && now - existing.lastSeen < SESSION_IDLE_MS) {
    existing.lastSeen = now;
    return { id, entry: existing, fresh: false };
  }
  if (existing) dropSession(id);
  purgeExpired(now);
  const ip = clientIp(req);
  let mine = 0;
  for (const entry of sessions.values()) if (entry.ip === ip) mine += 1;
  if (mine >= MAX_SESSIONS_PER_IP) {
    return { error: 'Too many solo tables from this connection. Close one and try again.' };
  }
  while (sessions.size >= MAX_SESSIONS) {
    let oldestId = null;
    let oldestSeen = Infinity;
    for (const [sid, entry] of sessions) {
      if (entry.lastSeen < oldestSeen) { oldestSeen = entry.lastSeen; oldestId = sid; }
    }
    if (!oldestId) break;
    dropSession(oldestId);
  }
  const freshId = crypto.randomBytes(SESSION_ID_BYTES).toString('hex');
  const entry = {
    session: T.createSession(), timer: null, lastSeen: now, ip,
    reads: 0, actions: 0, windowStart: now,
  };
  sessions.set(freshId, entry);
  return { id: freshId, entry, fresh: true };
}

/* Purpose: count one read or action against the session rate window.
 * Returns false when the session is over its bound for this minute. */
function withinRate(entry, kind) {
  const now = Date.now();
  if (now - entry.windowStart >= RATE_WINDOW_MS) {
    entry.windowStart = now;
    entry.reads = 0;
    entry.actions = 0;
  }
  entry[kind] += 1;
  return entry[kind] <= (kind === 'reads' ? MAX_READS_PER_WINDOW : MAX_ACTIONS_PER_WINDOW);
}

/* Purpose: schedule one table's next automatic step, one bot move or one
 * trick pause. A dropped session's timer finds no entry and does nothing. */
function schedule(id, entry) {
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  const session = entry.session;
  const delays = PACE_DELAYS[session.pace] || PACE_DELAYS.table;
  const step = (move, delay) => {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (sessions.get(id) !== entry) return;
      try { move(); } catch (error) { console.error('solo table step failed', error); }
      schedule(id, entry);
    }, delay);
    if (entry.timer.unref) entry.timer.unref();
  };
  if (session.phase === 'trickPause') {
    step(() => T.advanceAfterTrick(session), TRICK_PAUSE_OVERRIDE ?? delays.trick);
    return;
  }
  const seat = T.activeSeat(session);
  if (seat !== null && seat !== T.HUMAN_SEAT) {
    const jitter = BOT_DELAY_OVERRIDE === null ? crypto.randomInt(BOT_JITTER_MS) : 0;
    step(() => T.stepBot(session), (BOT_DELAY_OVERRIDE ?? delays.bot) + jitter);
  }
}

/* Purpose: send one JSON response with no caching, because game state
 * moves. A fresh session cookie rides along when one was just made. */
function sendJson(req, res, status, body, fresh) {
  const headers = {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (fresh) headers['Set-Cookie'] = sessionCookie(req, fresh);
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

/* Purpose: say whether a parsed value is a plain JSON object. */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/*
 * Purpose: read one small JSON request body. Returns { body } on success,
 * an empty body read as an empty object, or { status, error } for a body
 * over the limit or JSON that does not parse. Oversize bytes are discarded
 * as they arrive, never stored, and the request is answered rather than
 * destroyed so the client hears a clean 413.
 */
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return resolve({ status: 413, error: 'That action was too large.' });
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({ body: {} });
      try {
        const body = JSON.parse(raw);
        return resolve({ body: isRecord(body) ? body : {} });
      } catch {
        return resolve({ status: 400, error: 'That action was not valid JSON.' });
      }
    });
    req.on('error', () => resolve({ status: 400, error: 'That action could not be read.' }));
  });
}

/* Purpose: refuse a cross site action. SameSite already holds the cookie
 * back, and this origin check closes the rest: a browser action must come
 * from this same host when it names an origin at all. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/* Purpose: answer one API request for the visitor's own session. Health
 * makes no session. Unknown routes, including any test or scenario path,
 * are a plain 404 because those routes do not exist in this module. */
async function handleApi(req, res, pathname) {
  if (pathname === '/table/api/health') {
    if (req.method !== 'GET') return sendJson(req, res, 405, { ok: false, error: 'Read only.' });
    return sendJson(req, res, 200, { ok: true, version: TABLE_VERSION, solo: true });
  }
  const known = ['/table/api/state', '/table/api/start', '/table/api/blind',
    '/table/api/kitty', '/table/api/bid', '/table/api/play',
    '/table/api/next-hand', '/table/api/pace'];
  if (!known.includes(pathname)) {
    return sendJson(req, res, 404, { ok: false, error: 'Unknown action.' });
  }
  if (pathname === '/table/api/state' && req.method !== 'GET') {
    return sendJson(req, res, 405, { ok: false, error: 'Read only.' });
  }
  if (pathname !== '/table/api/state' && req.method !== 'POST') {
    return sendJson(req, res, 405, { ok: false, error: 'Actions are posted.' });
  }
  if (req.method === 'POST' && !sameOrigin(req)) {
    return sendJson(req, res, 403, { ok: false, error: 'That action came from another site.' });
  }
  const found = sessionFor(req);
  if (found.error) return sendJson(req, res, 429, { ok: false, error: found.error });
  const { id, entry } = found;
  const fresh = found.fresh ? id : null;
  if (pathname === '/table/api/state') {
    if (!withinRate(entry, 'reads')) {
      return sendJson(req, res, 429, { ok: false, error: 'Easy. The table needs a breath.' }, fresh);
    }
    return sendJson(req, res, 200, { ok: true, state: T.publicState(entry.session) }, fresh);
  }
  if (!withinRate(entry, 'actions')) {
    return sendJson(req, res, 429, { ok: false, error: 'Easy. One move at a time.' }, fresh);
  }
  const parsed = await readJson(req);
  if (parsed.error) return sendJson(req, res, parsed.status, { ok: false, error: parsed.error }, fresh);
  const body = parsed.body;
  const session = entry.session;
  let error = null;
  if (pathname === '/table/api/start') {
    // A new match replaces only this visitor's table, rules sanitized by
    // table-game against the production allow lists.
    entry.session = T.createSession({ settings: body.settings });
    T.startGame(entry.session);
  } else if (pathname === '/table/api/blind') error = T.humanBlind(session, body);
  else if (pathname === '/table/api/kitty') error = T.humanKitty(session, body.cardIds);
  else if (pathname === '/table/api/bid') error = T.humanBid(session, body);
  else if (pathname === '/table/api/play') error = T.applyPlay(session, T.HUMAN_SEAT, body.cardId);
  else if (pathname === '/table/api/next-hand') error = T.nextHand(session);
  else if (pathname === '/table/api/pace') error = T.setPace(session, body.pace);
  if (error) {
    return sendJson(req, res, 400, { ok: false, error, state: T.publicState(entry.session) }, fresh);
  }
  schedule(id, entry);
  return sendJson(req, res, 200, { ok: true, state: T.publicState(entry.session) }, fresh);
}

/* Purpose: pick the cache policy for one table path, per the header notes. */
function cacheControlFor(rel) {
  if (rel.startsWith('vendor/')) return VENDOR_CACHE;
  if (rel.startsWith('assets/')) return ASSET_CACHE;
  return APP_CACHE;
}

/*
 * Purpose: serve one file from public/table, refusing any path that escapes
 * it or names a kind of file the page does not ship. Every file carries an
 * ETag from its size and modified time, so a repeat visit revalidates with
 * a bodyless 304. HEAD gets the same headers with no body.
 */
function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = pathname === '/table/' ? 'index.html'
      : decodeURIComponent(pathname.slice('/table/'.length));
  } catch {
    res.writeHead(400); return res.end('bad path');
  }
  const file = path.normalize(path.join(TABLE_DIR, rel));
  if (!file.startsWith(TABLE_DIR + path.sep) || !MIME[path.extname(file)]) {
    res.writeHead(404); return res.end('not found');
  }
  fs.stat(file, (statError, stats) => {
    if (statError || !stats.isFile()) { res.writeHead(404); return res.end('not found'); }
    const etag = `"${stats.size}-${Math.floor(stats.mtimeMs)}"`;
    const headers = {
      'Content-Type': MIME[path.extname(file)],
      'Cache-Control': cacheControlFor(rel.split(path.sep).join('/')),
      ETag: etag,
      'Last-Modified': stats.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers); return res.end();
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...headers, 'Content-Length': stats.size }); return res.end();
    }
    return fs.readFile(file, (error, data) => {
      if (error) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { ...headers, 'Content-Length': data.length });
      return res.end(data);
    });
  });
  return undefined;
}

/*
 * Purpose: claim /table and everything under it, or return false so
 * server.js runs the classic game exactly as before. Bare /table redirects
 * to /table/ so the page's relative assets resolve under the table, and
 * nothing here loads on the classic page.
 */
function handleTable(req, res, url) {
  if (url.pathname === '/table') {
    res.writeHead(302, { Location: '/table/', 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  if (!url.pathname.startsWith('/table/')) return false;
  if (url.pathname.startsWith('/table/api/')) {
    handleApi(req, res, url.pathname).catch((error) => {
      console.error('solo table api failed', error);
      if (!res.headersSent) sendJson(req, res, 500, { ok: false, error: 'Server error.' });
    });
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); res.end('read only');
    return true;
  }
  serveStatic(req, res, url.pathname);
  return true;
}

// Idle tables leave on their own even when nobody new arrives. Unref, so
// this sweep never keeps a test or a shutting down server alive.
const sweepTimer = setInterval(() => purgeExpired(Date.now()), SWEEP_MS);
if (sweepTimer.unref) sweepTimer.unref();

module.exports = { handleTable, TABLE_VERSION };
