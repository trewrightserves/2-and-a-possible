/*
 * server.js: the multiplayer game server for 2 and a Possible.
 *
 * Parts: player records, rooms and avatars, public state, bots, hand flow,
 * client messages, and the HTTP and socket doors. Solo table routes live in
 * table-server.js and share only the rules.
 * How to test: npm test, plus node test/jjdd-bots-test.js from the app root.
 *
 * Module purpose: hold all game state server side and judge every move with
 * game.js, so no client ever decides a rule.
 * Flow: a host opens a room, seats fill, the host sets House Rules in the
 * lobby, then hands run blind, kitty, bidding, and play in order.
 * Invariants: each client only ever receives its own hand; opponents' cards
 * are never sent, only counts. Bots get the same public table a person sees
 * (see publicBotContext), never a hidden hand and never the secret renege
 * record. House Rule settings pass an allow list, so a bad value changes
 * nothing and an older client without a new key keeps the default.
 * Test location: test/e2e-test.js and the table and avatar suites.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const G = require('./game');
const BOTS = require('./bots');
// Solo Table Preview: isolated /table/ routes in table-server.js. It
// shares only game.js and bots.js rules, never rooms, sockets, or records.
const { handleTable } = require('./table-server');

const PORT = parseInt(process.env.PORT || '3001', 10);
const BOT_DELAY_MIN_MS = parseInt(process.env.BOT_DELAY_MIN_MS || '900', 10);
const BOT_DELAY_MAX_MS = parseInt(process.env.BOT_DELAY_MAX_MS || '2200', 10);
const TRICK_PAUSE_MS = parseInt(process.env.TRICK_PAUSE_MS || '1100', 10);
// Room expiration: a room with at least one human connected never
// expires (a parked background table on an open socket is in use, not
// idle). With zero humans connected, a lobby room expires after
// ROOM_IDLE_LOBBY_MS idle and an in-progress or finished game after
// ROOM_IDLE_GAME_MS, counted from the room's last human activity
// (create, join, any human message, or the last human disconnecting).
// A periodic sweep deletes expired rooms; a join against an expired
// code gets the same "Room not found" error as a bad code. All three
// values are env overridable so tests can run with short windows.
const ROOM_IDLE_LOBBY_MS = parseInt(process.env.ROOM_IDLE_LOBBY_MS || String(60 * 60 * 1000), 10);
const ROOM_IDLE_GAME_MS = parseInt(process.env.ROOM_IDLE_GAME_MS || String(2 * 60 * 60 * 1000), 10);
const ROOM_SWEEP_MS = parseInt(process.env.ROOM_SWEEP_MS || String(5 * 60 * 1000), 10);
// Player records live in a JSON file on disk next to the app. The path
// is env overridable so the test suite can run against a throwaway file.
const STATS_FILE = process.env.STATS_FILE || path.join(__dirname, 'stats.json');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ';
// Avatar looks, in fallback order. This allowlist is the whole protocol:
// clients may ask for one of these ids and nothing else, and every seat
// in a room wears a different one. The order matters because an invalid,
// missing, or taken request gets the first look still free in this list.
const AVATAR_IDS = ['host', 'junebug', 'bertha', 'peaches'];
// Bot cast names by look, so a bot never wears one cast face while
// answering to another cast name. The host look has no bot cast name,
// so that bot takes a plain name from the bot pool instead (see makeBot).
const BOT_CAST_NAME_BY_AVATAR = { junebug: 'Uncle June Bug', bertha: 'Auntie Bertha', peaches: 'Cousin Peaches' };
const rooms = new Map();
const activity = require('./activity-stats')(process.env.ACTIVITY_STATS_FILE || path.join(__dirname, 'data', 'stats.json'));

// ---------- player records ----------
// Career stats for human players, keyed by a player ID the client
// generates once and keeps in localStorage (no accounts, no sign up).
// Bots never get records, and neither do seats whose client sent no
// player ID (older clients play exactly as before). The store loads at
// boot; a missing or corrupt file starts empty rather than crashing.
// On the free hosting tier this file can reset on redeploys, which is
// an accepted limitation for the testers phase.
const STAT_FIELDS = ['gamesPlayed', 'gamesWon', 'handsPlayed', 'booksWon', 'bostons', 'tenOnFirst', 'nilsBid', 'nilsMade', 'blindsCalled', 'blindsMade', 'callOutsProven', 'callOutsCaught'];
function emptyStats(name) {
  const rec = { name: String(name || 'Player').slice(0, 20), updatedAt: 0 };
  for (const f of STAT_FIELDS) rec[f] = 0;
  return rec;
}
function sanitizeStats(raw, name) {
  const rec = emptyStats(raw && typeof raw.name === 'string' ? raw.name : name);
  if (raw && typeof raw === 'object') {
    for (const f of STAT_FIELDS) { const v = Math.floor(Number(raw[f])); if (Number.isFinite(v) && v > 0) rec[f] = v; }
    if (Number.isFinite(Number(raw.updatedAt))) rec.updatedAt = Number(raw.updatedAt);
  }
  return rec;
}
function loadStats() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [id, rec] of Object.entries(parsed)) if (cleanPlayerId(id)) out[id] = sanitizeStats(rec);
    return out;
  } catch { return {}; }
}
const statsStore = loadStats();
let statsSaveTimer = null;
function saveStats() {
  if (statsSaveTimer) return;
  statsSaveTimer = setTimeout(() => {
    statsSaveTimer = null;
    try { fs.writeFileSync(STATS_FILE, JSON.stringify(statsStore)); }
    catch (e) { console.error('stats save failed', e); }
  }, 250);
  if (statsSaveTimer.unref) statsSaveTimer.unref();
}
function cleanPlayerId(v) {
  if (typeof v !== 'string') return null;
  const id = v.trim();
  return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : null;
}
function ensureStats(id, name) {
  if (!statsStore[id]) statsStore[id] = emptyStats(name);
  return statsStore[id];
}
// The live record for a seated player, or null: bots and seats with no
// player ID never get records.
function statsRecordFor(player) {
  if (!player || player.isBot || !player.playerKey) return null;
  return ensureStats(player.playerKey, player.name);
}
// Attaches a client sent player ID to a seat. The latest name seen for
// the ID wins, so the record follows the player across rooms and days.
function attachPlayerId(player, rawId) {
  const id = cleanPlayerId(rawId);
  if (!id || player.isBot) return;
  player.playerKey = id;
  ensureStats(id, player.name).name = player.name;
}

// Chat rule: free text chat is open in the lobby, between hands, and at
// game over. During blind, bidding, kitty, and playing it is closed
// server side (no table talk that can carry strategy). Reactions from
// this preset list are allowed in every phase. The list is curated to
// carry no strategy: no cards, no suits, no digits, no bidding words.
const CHAT_OPEN_PHASES = ['lobby', 'handEnd', 'gameOver'];
const PRESET_REACTIONS = ['😂', '😎', '👏', '🔥', '😮', '🎉', '😅', '🤝'];
const CHAT_MIN_INTERVAL_MS = 400;
const REACTION_MIN_INTERVAL_MS = 800;
// Renege Call Outs penalty: books lost by the penalized team at scoring.
const RENEGE_PENALTY_BOOKS = 3;

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  } while (rooms.has(code));
  return code;
}
function newId() { return crypto.randomBytes(8).toString('hex'); }
function newToken() { return crypto.randomBytes(16).toString('hex'); }

function defaultSettings() {
  return {
    targetScore: 500,  // points target when gameFormat is 'points': 250 | 350 | 500 | 750
    gameFormat: 'points', // Game Format: 'points' (race to targetScore) or 'bestOf7' (first to 4 rounds won)
    jjdd: false,       // House Rule: Joker Joker Deuce Deuce
    jjddDeuceHigh: 'spade', // Which JJDD deuce rides higher: 'spade' (the original order) or 'diamond'
    kitty: 'off',      // House Rule: the Kitty mode: 'off' | 'highbidder' | 'dealer' (legacy boolean true meant 'highbidder')
    firstHandBidsItself: false, // House Rule: no bidding on hand 1, the hand scores what it takes
    blindBids: false,  // House Rule: a team down 100 or more may call a blind team bid before seeing cards
    renegeCallOuts: false, // House Rule: off suit play is allowed and can be called out (see handTricks)
    format: 'partners' // Partners is the v1 format (seats 0+2 vs 1+3)
  };
}

// ---------- avatars ----------
// Purpose: keep one look per seat in a room without ever turning a
// player away over a portrait. Flow: a new seat asks for a look, the
// server honors it when it is on the allowlist and still free, and
// otherwise seats the player in the first free look. A lobby change is
// stricter (see setAvatar) because the player can see what is taken.
// Invariants: avatars are unique across humans and bots in a room, a
// reconnect never changes the seat look, and bots only take what the
// humans left. Tests: test/avatar-test.js.

// Purpose: return the avatar id only when it is exactly on the
// allowlist, so junk, wrong case, and non strings all read as no ask.
function cleanAvatar(value) {
  return typeof value === 'string' && AVATAR_IDS.includes(value) ? value : null;
}
// Purpose: pick the look for a brand new seat. The requested look wins
// when it is valid and free; an invalid, missing, or taken request
// falls back to the first free look in AVATAR_IDS order. Rooms cap at
// four seats and there are four looks, so a free look always exists
// for a seat the room had room for. Returns null only if every look
// is taken, which a legal seat can never hit.
function avatarForNewSeat(players, requested) {
  const taken = new Set(players.map(p => p.avatar));
  const asked = cleanAvatar(requested);
  if (asked && !taken.has(asked)) return asked;
  return AVATAR_IDS.find(id => !taken.has(id)) || null;
}

function makePlayer(name) {
  return {
    id: newId(), token: newToken(), playerKey: null,
    name: String(name || 'Player').slice(0, 20),
    avatar: null, // set when the seat is taken; see avatarForNewSeat
    ws: null, connected: false, isBot: false, personality: null,
    hand: [], bid: null, tricks: 0, _botTimer: null, _botFor: null,
    blindDecision: 'none', // none | pending | blind | look | covered
    lastChatAt: 0, lastReactionAt: 0,
  };
}
// Purpose: seat a bot in the first look the humans left free, named
// for that look when the cast has a name for it. Uniqueness wins over
// casting: if Bertha is taken, no bot is called Auntie Bertha, and if
// a human already sits under a cast name, the bot takes a plain pool
// name rather than doubling it. Personality still rotates by bot
// count, exactly as before avatars, so bot play does not change.
function makeBot(room) {
  const avatar = avatarForNewSeat(room.players, null);
  const used = new Set(room.players.map(p => p.name));
  const castName = BOT_CAST_NAME_BY_AVATAR[avatar];
  const castNames = new Set(Object.values(BOT_CAST_NAME_BY_AVATAR));
  let name = castName && !used.has(castName) ? castName : null;
  if (!name) name = BOTS.BOT_NAMES.find(n => !used.has(n) && !castNames.has(n));
  if (!name) {
    let n = room.players.filter(p => p.isBot).length + 1;
    while (used.has(`Bot Cousin ${n}`)) n += 1;
    name = `Bot Cousin ${n}`;
  }
  const botCount = room.players.filter(p => p.isBot).length;
  const bot = makePlayer(name);
  bot.avatar = avatar;
  activity.count('botSeats');
  bot.isBot = true;
  bot.personality = BOTS.PERSONALITY_ORDER[botCount % BOTS.PERSONALITY_ORDER.length];
  bot.connected = true;
  return bot;
}
function makeRoom(host) {
  const room = {
    code: newCode(), hostId: host.id, players: [host],
    phase: 'lobby', settings: defaultSettings(),
    dealerIdx: 0, handNumber: 0,
    scores: [0, 0], bags: [0, 0],
    roundsWon: [0, 0], gameOverReason: null,
    bids: [null, null, null, null],
    blindEligible: [false, false], teamBlind: [null, null],
    bidTurn: null, currentTurn: null, leaderIdx: null,
    trick: [], tricksWon: [0, 0, 0, 0], spadesBroken: false,
    kitty: [], kittyCards: [], kittyWinnerIdx: null, kittyAfterBlind: false,
    lastHand: null, lastTrick: null, winnerTeam: null,
    trickTimer: null, createdAt: Date.now(), lastActivity: Date.now(),
    chatLog: [],
    // Renege Call Outs state for the current hand.
    handTricks: [],      // completed tricks with secret renege records
    trickRecords: [],    // records for the trick currently being played
    accusations: [null, null], // per team: the adjudicated call out this hand
    bookAdjust: [0, 0],  // per team book adjustments applied at scoring
    lastCallOut: null,
    scoreSnapshot: null, // scores/bags/roundsWon at hand start (handEnd re-score base)
    statsHandCounted: false, // career stats for the current hand are final
    statsGameCounted: false, // career game stats for the current game are final
  };
  rooms.set(room.code, room);
  activity.count('rooms');
  return room;
}
function teamOf(seat) { return seat % 2; }
function connectedHumans(room) { return room.players.filter(p => !p.isBot && p.connected).length; }
function touchRoom(room) { room.lastActivity = Date.now(); }
// Legal card ids for the player whose turn it is, honoring the Renege
// Call Outs toggle: with the toggle on and a trick already led, any card
// in hand may be played (following suit is a table rule, not a server
// block). Leading is unchanged: spades still cannot be led before they
// break, and that comes from legalCards.
function legalIdsFor(room, player) {
  const legal = G.legalCards(player.hand, room.trick, room.settings, room.spadesBroken);
  if (room.settings.renegeCallOuts && room.trick.length > 0) return player.hand.map(c => c.id);
  return legal.map(c => c.id);
}
// True while the First Hand Bids Itself rule is running this room: the
// setting is on and the current (or just scored) hand is hand 1.
function isSelfBidHand(room) { return !!(room.settings.firstHandBidsItself && room.handNumber === 1); }
function effectiveHost(room) {
  const host = room.players.find(p => p.id === room.hostId);
  if (host && host.connected) return host;
  return room.players.find(p => p.connected && !p.isBot) || room.players.find(p => p.connected) || host;
}
function isHost(room, player) { const h = effectiveHost(room); return h && h.id === player.id; }

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

// ---------- state ----------
function stateFor(room, me) {
  const mySeat = room.players.indexOf(me);
  const host = effectiveHost(room);
  // During the blind window, a player who still owes a blind call has not
  // seen their cards: the server sends an empty hand, only the count in
  // the players list. The moment they look or call blind, cards come out.
  const cardsHidden = room.phase === 'blind' && me.blindDecision === 'pending';
  return {
    type: 'state',
    code: room.code,
    phase: room.phase,
    settings: room.settings,
    isHost: isHost(room, me),
    blindEligible: room.blindEligible,
    teamBlind: room.teamBlind,
    you: {
      id: me.id, name: me.name, avatar: me.avatar, seat: mySeat,
      team: mySeat >= 0 ? teamOf(mySeat) : null,
      blindDecision: me.blindDecision,
      hand: cardsHidden ? [] : G.sortHand(me.hand, room.settings),
      bid: me.bid, tricks: me.tricks,
      isBot: !!me.isBot,
      legal: room.phase === 'playing' && room.currentTurn === mySeat
        ? legalIdsFor(room, me) : [],
      kittyCards: room.phase === 'kitty' && room.kittyWinnerIdx === mySeat ? (room.kittyCards || []) : [],
      // This player's own career record (null when the seat carries no
      // player ID). Updated in place as hands and games finalize.
      stats: me.playerKey ? { ...(statsStore[me.playerKey] || emptyStats(me.name)) } : null,
    },
    players: room.players.map((p, i) => ({
      id: p.id, name: p.name, avatar: p.avatar, seat: i, team: teamOf(i),
      connected: p.connected, isBot: !!p.isBot,
      personality: p.isBot ? BOTS.PERSONALITIES[p.personality].label : null,
      isHost: host && p.id === host.id,
      cardCount: p.hand.length,
      bid: p.bid ? G.bidLabel(p.bid) : null,
      blindDecision: p.blindDecision,
      tricks: p.tricks,
      // Compact public career line so the table can size each other up.
      career: (!p.isBot && p.playerKey && statsStore[p.playerKey])
        ? { gamesWon: statsStore[p.playerKey].gamesWon, booksWon: statsStore[p.playerKey].booksWon }
        : null,
    })),
    dealerIdx: room.dealerIdx,
    handNumber: room.handNumber,
    selfBidHand: isSelfBidHand(room),
    scores: room.scores, bags: room.bags,
    bidTurn: room.bidTurn, currentTurn: room.currentTurn, leaderIdx: room.leaderIdx,
    trick: room.trick.map(t => ({ seat: t.playerIdx, name: room.players[t.playerIdx].name, card: t.card })),
    lastTrick: room.lastTrick,
    tricksWon: room.tricksWon,
    spadesBroken: room.spadesBroken,
    kittyWinnerIdx: room.kittyWinnerIdx,
    kittyCount: (room.kittyCards || []).length,
    lastHand: room.lastHand,
    winnerTeam: room.winnerTeam,
    roundsWon: room.roundsWon,
    gameOverReason: room.gameOverReason,
    chat: room.chatLog.slice(-50),
    chatOpen: CHAT_OPEN_PHASES.includes(room.phase),
    // Public view of completed tricks for the call out panel: cards and
    // seats only. The secret renege record (who held the led suit) is
    // never sent.
    handTricks: room.handTricks.map(t => ({
      n: t.n, ledSuit: t.ledSuit,
      plays: t.plays.map(p => ({ seat: p.seat, name: room.players[p.seat].name, card: p.card })),
    })),
    accusations: room.accusations.map(a => a
      ? { used: true, proven: a.proven, accusedSeat: a.accusedSeat, trickN: a.trickN, accuserSeat: a.accuserSeat }
      : { used: false }),
    bookAdjust: room.bookAdjust.slice(),
    lastCallOut: room.lastCallOut,
    standings: [0, 1].map(t => ({ team: t, score: room.scores[t], bags: room.bags[t], players: [room.players[t], room.players[t + 2]].filter(Boolean).map(p => p.name) })),
  };
}
function send(player, obj) { if (player.ws && player.ws.readyState === 1) player.ws.send(JSON.stringify(obj)); }
function broadcastEvent(room, obj) { for (const p of room.players) if (p.connected) send(p, obj); }
function fail(player, message) { send(player, { type: 'error', message }); }
function broadcast(room) { for (const p of room.players) if (p.connected) send(p, stateFor(room, p)); driveBots(room); }

// ---------- bots ----------
function botDelay() { return BOT_DELAY_MIN_MS + Math.floor(Math.random() * Math.max(1, BOT_DELAY_MAX_MS - BOT_DELAY_MIN_MS)); }
function scheduleBot(room, bot, tag, act) {
  if (bot._botTimer && bot._botFor !== tag) { clearTimeout(bot._botTimer); bot._botTimer = null; bot._botFor = null; }
  if (bot._botTimer) return;
  bot._botFor = tag;
  bot._botTimer = setTimeout(() => {
    bot._botTimer = null; bot._botFor = null;
    if (!rooms.has(room.code) || !room.players.includes(bot)) return;
    try { act(); } catch (e) { console.error('bot action error', e); }
  }, botDelay());
  if (bot._botTimer.unref) bot._botTimer.unref();
}
// Purpose: the public table a bot may judge from, and nothing more. Bids,
// books, scores, bags, and completed tricks are what every person at the
// table already saw. Completed tricks are rebuilt as seat and card only, so
// the secret renege record filed on handTricks (who still held the led suit)
// can never reach a bot. Hidden hands are not here at all.
function publicBotContext(room, seat) {
  return {
    seat,
    bids: room.bids.map(b => (b ? { ...b } : null)),
    books: room.tricksWon.slice(),
    scores: room.scores.slice(),
    bags: room.bags.slice(),
    playedTricks: room.handTricks.map(t => ({
      plays: t.plays.map(play => ({ playerIdx: play.seat, card: play.card })),
    })),
    handNumber: room.handNumber,
    selfBidHand: isSelfBidHand(room),
  };
}
function driveBots(room) {
  for (const bot of room.players.filter(p => p.isBot)) {
    const seat = room.players.indexOf(bot);
    if (room.phase === 'blind' && bot.blindDecision === 'pending') {
      scheduleBot(room, bot, `blind:${room.handNumber}:${seat}`, () => {
        if (room.phase !== 'blind' || bot.blindDecision !== 'pending') return;
        const v = BOTS.chooseBlind(bot.personality, bot.hand, room.settings);
        handleMessage(room, bot, v ? { type: 'blindDeclare', value: v } : { type: 'blindLook' });
      });
    }
    if (room.phase === 'bidding' && room.bidTurn === seat && !bot.bid) {
      scheduleBot(room, bot, `bid:${room.handNumber}:${seat}`, () => {
        if (room.phase !== 'bidding' || room.bidTurn !== seat || bot.bid) return;
        handleMessage(room, bot, { type: 'bid', ...bidMsg(BOTS.chooseBid(bot.personality, bot.hand, room.settings, Math.random, publicBotContext(room, seat))) });
      });
    }
    if (room.phase === 'kitty' && room.kittyWinnerIdx === seat) {
      scheduleBot(room, bot, `kitty:${room.handNumber}:${seat}`, () => {
        if (room.phase !== 'kitty' || room.kittyWinnerIdx !== seat) return;
        if (G.kittyMode(room.settings) === 'dealer') {
          const swaps = BOTS.chooseDealerKittySwap(bot.personality, bot.hand, room.kitty, room.settings);
          handleMessage(room, bot, { type: 'kittySwap', cardIds: swaps });
        } else {
          const discards = BOTS.chooseKittyDiscards(bot.personality, bot.hand, room.settings, G.kittySizeFor(room.settings));
          handleMessage(room, bot, { type: 'kittyDiscard', cardIds: discards });
        }
      });
    }
    if (room.phase === 'playing' && room.currentTurn === seat) {
      scheduleBot(room, bot, `play:${room.handNumber}:${room.tricksWon.reduce((a, b) => a + b, 0)}:${room.trick.length}:${seat}`, () => {
        if (room.phase !== 'playing' || room.currentTurn !== seat) return;
        const id = BOTS.chooseCard(bot.personality, bot.hand, room.trick, room.settings, room.spadesBroken, seat, Math.random, publicBotContext(room, seat));
        handleMessage(room, bot, { type: 'playCard', cardId: id });
      });
    }
  }
}
function bidMsg(bid) {
  if (bid.kind === 'nil') return { bidKind: 'nil' };
  if (bid.kind === 'possible') return { bidKind: 'possible' };
  return { bidKind: 'num', bidValue: bid.value };
}

// ---------- hand flow ----------
function startGame(room) {
  activity.count('gamesStarted');
  room.scores = [0, 0]; room.bags = [0, 0];
  room.roundsWon = [0, 0]; room.gameOverReason = null;
  room.handNumber = 0; room.dealerIdx = 0; room.winnerTeam = null; room.lastHand = null;
  room.statsGameCounted = false;
  startHand(room);
}
function startHand(room) {
  room.handNumber += 1;
  room.statsHandCounted = false;
  if (room.handNumber > 1) room.dealerIdx = (room.dealerIdx + 1) % 4;
  const s = room.settings;
  const deck = shuffle(G.buildDeck(s));
  const hs = G.handSizeFor(s);
  room.players.forEach((p, i) => {
    p.hand = deck.slice(i * hs, (i + 1) * hs);
    p.bid = null; p.tricks = 0; p.blindDecision = 'none';
  });
  room.teamBlind = [null, null];
  room.blindEligible = [false, false];
  const kMode = G.kittyMode(s);
  room.kitty = kMode === 'off' ? [] : deck.slice(4 * hs, 4 * hs + G.kittySizeFor(s));
  room.kittyCards = room.kitty.slice();
  room.kittyAfterBlind = false;
  room.bids = [null, null, null, null];
  room.tricksWon = [0, 0, 0, 0];
  room.trick = []; room.lastTrick = null;
  room.spadesBroken = false;
  room.handTricks = [];
  room.trickRecords = [];
  room.accusations = [null, null];
  room.bookAdjust = [0, 0];
  room.lastCallOut = null;
  room.scoreSnapshot = { scores: room.scores.slice(), bags: room.bags.slice(), roundsWon: room.roundsWon.slice() };
  room.kittyWinnerIdx = null;
  room.currentTurn = null; room.leaderIdx = null;
  if (isSelfBidHand(room)) {
    // First Hand Bids Itself: no bidding round at all on hand 1. No Nil,
    // no signature bid. With a Kitty mode on there is no high bidder, so
    // the dealer does the kitty exchange on this hand (the 4 card put
    // back in High Bidder mode, the up to 2 card trade in Dealer's mode).
    room.bidTurn = null;
    if (kMode === 'highbidder') {
      room.kittyWinnerIdx = room.dealerIdx;
      const dealer = room.players[room.dealerIdx];
      dealer.hand = dealer.hand.concat(room.kitty);
      room.phase = 'kitty';
      broadcast(room);
      return;
    }
    if (kMode === 'dealer') { beginDealerKitty(room); return; }
    beginPlay(room);
    return;
  }
  if (s.blindBids) {
    // Blind Bids window: a team trailing by 100 or more at the start of
    // the hand may call a blind team bid before seeing any cards. Never
    // on a First Hand Bids Itself hand (that hand has no bidding at all;
    // the self bid branch above already returned).
    for (let t = 0; t < 2; t++) {
      if (room.scores[t] + 100 <= room.scores[1 - t]) room.blindEligible[t] = true;
    }
    if (room.blindEligible[0] || room.blindEligible[1]) {
      room.players.forEach((p, i) => { if (room.blindEligible[teamOf(i)]) p.blindDecision = 'pending'; });
      room.phase = 'blind';
      room.bidTurn = null;
      // Dealer's Kitty waits for the blind window: the trade needs the
      // dealer to see cards, and nobody sees cards before a blind call.
      // checkBlindDone runs the trade when the window closes, unless the
      // dealer's own team declared blind (then it is skipped).
      room.kittyAfterBlind = kMode === 'dealer';
      broadcast(room);
      return;
    }
  }
  if (kMode === 'dealer') { beginDealerKitty(room); return; }
  room.phase = 'bidding';
  room.bidTurn = (room.dealerIdx + 1) % 4;
  broadcast(room);
}
// Dealer's Kitty: the dealer works the 2 card kitty before bidding.
// The kitty cards stay out of the dealer's hand; he alone sees them in
// his state (kittyCards) and trades hand cards for them with kittySwap.
function beginDealerKitty(room) {
  room.kittyWinnerIdx = room.dealerIdx;
  room.phase = 'kitty';
  broadcast(room);
}
// After the dealer trade: a First Hand Bids Itself hand goes straight
// to play, a hand whose bids are all in already (a blind window ran
// first and both sides are covered) also goes straight to play, and
// anything else opens bidding with the first player still owing a bid.
function proceedAfterDealerKitty(room) {
  room.kittyCards = [];
  if (isSelfBidHand(room)) { beginPlay(room); return; }
  if (room.players.every(p => p.bid)) { beginPlay(room); return; }
  room.phase = 'bidding';
  let next = (room.dealerIdx + 1) % 4;
  while (room.players[next].bid) next = (next + 1) % 4;
  room.bidTurn = next;
  broadcast(room);
}
// The blind window closes when every player who owed a call has made one
// (declared, looked, or been covered by their partner's declaration).
// Returns true when it closed the window.
function checkBlindDone(room) {
  if (room.phase !== 'blind') return false;
  if (room.players.some(p => p.blindDecision === 'pending')) return false;
  if (room.kittyAfterBlind) {
    room.kittyAfterBlind = false;
    // The dealer trade runs now, before bidding, unless the dealer's
    // own team declared a blind bid: then the dealer must not see the
    // kitty, the trade is skipped, and the kitty stays buried unseen.
    if (!room.teamBlind[teamOf(room.dealerIdx)]) { beginDealerKitty(room); return true; }
  }
  if (room.players.every(p => p.bid)) { finishBidding(room); return true; }
  room.phase = 'bidding';
  let next = (room.dealerIdx + 1) % 4;
  while (room.players[next].bid) next = (next + 1) % 4;
  room.bidTurn = next;
  broadcast(room);
  return true;
}
function finishBidding(room) {
  // Highest individual bidder takes the kitty. Ties go to the earliest bidder.
  // (Dealer's Kitty never reaches this branch: its trade ran before bidding.)
  if (G.kittyMode(room.settings) === 'highbidder') {
    let bestSeat = 0, bestVal = -1, bestOrder = 99;
    room.players.forEach((p, i) => {
      const v = G.bidValue(p.bid);
      const order = (i - room.bidTurn + 4) % 4;
      if (v > bestVal || (v === bestVal && order < bestOrder)) { bestVal = v; bestSeat = i; bestOrder = order; }
    });
    room.kittyWinnerIdx = bestSeat;
    const winner = room.players[bestSeat];
    winner.hand = winner.hand.concat(room.kitty);
    room.phase = 'kitty';
    broadcast(room);
    return;
  }
  beginPlay(room);
}
function beginPlay(room) {
  room.kitty = [];
  room.kittyCards = [];
  room.phase = 'playing';
  room.leaderIdx = (room.dealerIdx + 1) % 4;
  room.currentTurn = room.leaderIdx;
  broadcast(room);
}
function completeTrick(room) {
  const winIdx = G.trickWinner(room.trick, room.settings);
  const winSeat = room.trick[winIdx].playerIdx;
  room.players[winSeat].tricks += 1;
  room.tricksWon[winSeat] += 1;
  // A trump played on a non trump lead breaks spades.
  const ledSuit = G.effectiveSuit(room.trick[0].card, room.settings);
  if (ledSuit !== 'S' && room.trick.some(t => G.isTrump(t.card, room.settings))) room.spadesBroken = true;
  if (room.trick.some(t => G.isTrump(t.card, room.settings)) && ledSuit === 'S') room.spadesBroken = true;
  room.lastTrick = {
    plays: room.trick.map(t => ({ seat: t.playerIdx, name: room.players[t.playerIdx].name, card: t.card })),
    winnerSeat: winSeat, winnerName: room.players[winSeat].name,
    // Cut: the winner took the trick with a trump over a non trump lead.
    cut: G.isCutTrick(room.trick, room.settings),
  };
  // File the completed book for Renege Call Outs, with its secret record.
  room.handTricks.push({ n: room.handTricks.length + 1, ledSuit, plays: room.trickRecords.slice() });
  room.trickRecords = [];
  room.trick = [];
  room.leaderIdx = winSeat;
  room.currentTurn = null;
  broadcast(room);
  room.trickTimer = setTimeout(() => {
    room.trickTimer = null;
    if (!rooms.has(room.code)) return;
    if (room.players.every(p => p.hand.length === 0)) return scoreHand(room);
    room.currentTurn = winSeat;
    room.phase = 'playing';
    broadcast(room);
  }, TRICK_PAUSE_MS);
  if (room.trickTimer.unref) room.trickTimer.unref();
}
// Scores the current hand from the hand start snapshot, with any
// Renege Call Out book adjustments applied. Idempotent: a call out made
// during the handEnd summary re-runs this and the whole hand (scores,
// bags, rounds, Boston, 10 on the first hand, game over) is rejudged on
// the final adjusted books. Order of operations, as documented: renege
// adjustments land BEFORE bids are judged, before Boston, and before
// the 10 on the first hand check, because all of them read the adjusted
// team books produced here.
function applyHandScore(room) {
  const snap = room.scoreSnapshot || { scores: [0, 0], bags: [0, 0], roundsWon: [0, 0] };
  const selfBid = isSelfBidHand(room);
  const results = [];
  const newScores = [0, 0], newBags = [0, 0];
  for (let team = 0; team < 2; team++) {
    const seats = [team, team + 2];
    const adjTricks = G.adjustTeamTricks(seats.map(s => room.players[s].tricks), room.bookAdjust[team]);
    const r = selfBid
      ? G.scoreSelfBidTeam(adjTricks, snap.bags[team])
      : G.scoreTeam(seats.map(s => room.players[s].bid), adjTricks, snap.bags[team]);
    newScores[team] = snap.scores[team] + r.total;
    newBags[team] = r.bagsAfter % 10;
    results.push({ team, seats, ...r, scoreAfter: newScores[team] });
  }
  room.scores = newScores;
  room.bags = newBags;
  const outcome = G.evaluateHandEnd({
    handNumber: room.handNumber,
    teamBooks: results.map(r => r.teamTricks),
    totalBooks: G.handSizeFor(room.settings),
    handTotals: results.map(r => r.total),
    handSets: results.map(r => !!r.set),
    scores: room.scores.slice(),
    targetScore: room.settings.targetScore,
    gameFormat: room.settings.gameFormat,
    roundsWon: snap.roundsWon,
  });
  room.roundsWon = outcome.roundsWonAfter;
  room.lastHand = {
    handNumber: room.handNumber,
    selfBid,
    bids: selfBid ? room.players.map(() => 'Bids itself') : room.players.map(p => G.bidLabel(p.bid)),
    tricks: room.players.map(p => p.tricks),
    results,
    scores: room.scores.slice(),
    bostonTeam: outcome.bostonTeam,
    tenOnFirstTeam: outcome.tenOnFirstTeam,
    roundWinner: outcome.roundWinner,
    roundsWon: room.roundsWon.slice(),
    bookAdjust: room.bookAdjust.slice(),
  };
  if (outcome.winnerTeam !== null) {
    room.winnerTeam = outcome.winnerTeam;
    room.gameOverReason = outcome.gameOverReason;
    room.phase = 'gameOver';
  } else {
    room.winnerTeam = null;
    room.gameOverReason = null;
    room.phase = 'handEnd';
  }
  broadcast(room);
  // A hand that ends the game is final the moment it lands (call outs
  // are closed at game over), so its career stats settle right here. A
  // hand that stops at the summary is NOT final yet: a handEnd call
  // out can still re-score it, so its stats wait for the next deal
  // (see the nextHand handler and finalizeHandStats).
  if (room.phase === 'gameOver') { finalizeHandStats(room); finalizeGameStats(room); broadcast(room); }
}
function scoreHand(room) { applyHandScore(room); }

// ---------- career stats finalizing ----------
// Hand stats are counted exactly once per hand per player, and only
// when the hand is FINAL: when the next hand is dealt, or when the
// hand ended the game. That is what keeps the idempotent handEnd
// re-score from double counting: applyHandScore may run several times
// for one hand, but this runs once, reading the hand's final record
// (room.lastHand) and the final adjudications (room.accusations).
// Books are the raw per seat trick counts: the books the player
// personally took at the table. Boston and 10 on the first hand read
// the hand's official flags, which already include any renege book
// adjustments, matching how the game itself judges them.
function finalizeHandStats(room) {
  if (room.statsHandCounted || !room.lastHand) return;
  room.statsHandCounted = true;
  const lh = room.lastHand;
  let changed = false;
  room.players.forEach((p, seat) => {
    const rec = statsRecordFor(p);
    if (!rec) return;
    changed = true;
    const team = teamOf(seat);
    const myBooks = lh.tricks[seat] || 0;
    rec.handsPlayed += 1;
    rec.booksWon += myBooks;
    if (lh.bostonTeam === team) rec.bostons += 1;
    if (lh.tenOnFirstTeam === team) rec.tenOnFirst += 1;
    if (p.bid && p.bid.kind === 'nil') {
      rec.nilsBid += 1;
      if (myBooks === 0) rec.nilsMade += 1;
    }
    const tb = room.teamBlind && room.teamBlind[team];
    if (tb && tb.declarerSeat === seat) {
      rec.blindsCalled += 1;
      const res = lh.results[team];
      if (res && res.blindValue > 0 && !res.set) rec.blindsMade += 1;
    }
    rec.updatedAt = Date.now();
  });
  for (let t = 0; t < 2; t++) {
    const acc = room.accusations && room.accusations[t];
    if (!acc || !acc.proven) continue;
    const accuser = statsRecordFor(room.players[acc.accuserSeat]);
    if (accuser) { accuser.callOutsProven += 1; accuser.updatedAt = Date.now(); changed = true; }
    const accused = statsRecordFor(room.players[acc.accusedSeat]);
    if (accused) { accused.callOutsCaught += 1; accused.updatedAt = Date.now(); changed = true; }
  }
  if (changed) saveStats();
}
// Game stats settle once per game, at game over: every seated human
// banks a played game, and the winning team's humans bank a win. Any
// game over reason counts, including 10 on the first hand and Best of 7.
function finalizeGameStats(room) {
  if (room.statsGameCounted) return;
  room.statsGameCounted = true;
  activity.count('gamesCompleted');
  let changed = false;
  room.players.forEach((p, seat) => {
    const rec = statsRecordFor(p);
    if (!rec) return;
    changed = true;
    rec.gamesPlayed += 1;
    if (room.winnerTeam !== null && room.winnerTeam !== undefined && teamOf(seat) === room.winnerTeam) rec.gamesWon += 1;
    rec.updatedAt = Date.now();
  });
  if (changed) saveStats();
}

// ---------- messages ----------
function handleMessage(room, player, msg) {
  // Human activity keeps the room alive; bot moves do not (bots finish
  // a hand after everyone leaves, and that is not somebody using it).
  if (!player.isBot) touchRoom(room);
  const seat = room.players.indexOf(player);
  switch (msg.type) {
    case 'setSettings': {
      if (!isHost(room, player) || room.phase !== 'lobby') return fail(player, 'Only the host can change House Rules in the lobby.');
      const s = msg.settings || {};
      if ([250, 350, 500, 750].includes(s.targetScore)) room.settings.targetScore = s.targetScore;
      if (['points', 'bestOf7'].includes(s.gameFormat)) room.settings.gameFormat = s.gameFormat;
      if (typeof s.jjdd === 'boolean') room.settings.jjdd = s.jjdd;
      // Only the two named orders land. A bad value or a missing key from an
      // older client leaves the table choice, or the spade default, alone.
      if (G.JJDD_DEUCE_HIGHS.includes(s.jjddDeuceHigh)) room.settings.jjddDeuceHigh = s.jjddDeuceHigh;
      if (['off', 'highbidder', 'dealer'].includes(s.kitty)) room.settings.kitty = s.kitty;
      else if (typeof s.kitty === 'boolean') room.settings.kitty = s.kitty ? 'highbidder' : 'off';
      if (typeof s.firstHandBidsItself === 'boolean') room.settings.firstHandBidsItself = s.firstHandBidsItself;
      if (typeof s.blindBids === 'boolean') room.settings.blindBids = s.blindBids;
      if (typeof s.renegeCallOuts === 'boolean') room.settings.renegeCallOuts = s.renegeCallOuts;
      broadcast(room);
      break;
    }
    case 'chat': {
      // No table talk: free text is closed while a hand is being bid or
      // played. The server enforces it; the client only mirrors it.
      if (!CHAT_OPEN_PHASES.includes(room.phase)) return fail(player, 'Chat is closed during play. No table talk.');
      const now = Date.now();
      if (now - player.lastChatAt < CHAT_MIN_INTERVAL_MS) return fail(player, 'Easy, one message at a time.');
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return fail(player, 'Say something first.');
      player.lastChatAt = now;
      room.chatLog.push({ kind: 'chat', name: player.name, seat, text, at: now });
      if (room.chatLog.length > 100) room.chatLog = room.chatLog.slice(-100);
      broadcast(room);
      break;
    }
    case 'reaction': {
      const emoji = String(msg.emoji || '');
      if (!PRESET_REACTIONS.includes(emoji)) return fail(player, 'That reaction is not on the table. Pick one from the palette.');
      const now = Date.now();
      if (now - player.lastReactionAt < REACTION_MIN_INTERVAL_MS) return fail(player, 'Easy, one reaction at a time.');
      player.lastReactionAt = now;
      room.chatLog.push({ kind: 'reaction', name: player.name, seat, emoji, at: now });
      if (room.chatLog.length > 100) room.chatLog = room.chatLog.slice(-100);
      broadcastEvent(room, { type: 'reactionFx', seat, name: player.name, emoji });
      broadcast(room);
      break;
    }
    case 'callOut': {
      if (!room.settings.renegeCallOuts) return fail(player, 'Renege Call Outs are not on at this table.');
      if (room.phase !== 'playing' && room.phase !== 'handEnd') return fail(player, 'Call outs open once books are on the table, and close when the next hand is dealt.');
      if (!room.handTricks.length) return fail(player, 'No completed books to call out yet.');
      const myTeam = teamOf(seat);
      if (room.accusations[myTeam]) return fail(player, 'Your team already called one out this hand. One per team per hand.');
      const accusedSeat = msg.accusedSeat | 0;
      if (!(accusedSeat >= 0 && accusedSeat < room.players.length) || accusedSeat === seat) return fail(player, 'Pick an opponent to accuse.');
      if (teamOf(accusedSeat) === myTeam) return fail(player, 'You cannot call out your own partner.');
      const trickRec = room.handTricks.find(t => t.n === (msg.trickN | 0));
      if (!trickRec) return fail(player, 'That book is not on the table this hand.');
      const playRec = trickRec.plays.find(p => p.seat === accusedSeat);
      if (!playRec) return fail(player, 'That player has no card in that book.');
      // Adjudication against the secret record for that exact book.
      // Invalid accusations above never reach this point and do not use
      // up the team's one call out; only an adjudicated one does.
      const proven = playRec.renege === true;
      const penalizedTeam = proven ? teamOf(accusedSeat) : myTeam;
      room.bookAdjust[penalizedTeam] -= RENEGE_PENALTY_BOOKS;
      room.accusations[myTeam] = { accuserSeat: seat, accusedSeat, trickN: trickRec.n, proven };
      room.lastCallOut = {
        accuserSeat: seat, accuserName: player.name,
        accusedSeat, accusedName: room.players[accusedSeat].name,
        trickN: trickRec.n, proven, penalizedTeam, penaltyBooks: RENEGE_PENALTY_BOOKS,
        // Minimal proof: the already public cards of that book, plus the
        // one led suit card the accused held at that past moment. No
        // current hand or unplayed card is ever revealed.
        heldCardLabel: proven ? playRec.heldCardLabel : null,
        handNumber: room.handNumber,
      };
      broadcastEvent(room, { type: 'callOutResult', ...room.lastCallOut });
      if (room.phase === 'handEnd') { applyHandScore(room); break; }
      broadcast(room);
      break;
    }
    case 'setAvatar': {
      // Changing looks is a lobby move for humans only. Unlike seating,
      // a bad ask here is an error the player can act on, not a silent
      // fallback: the picker already shows which looks are taken, so
      // the server only has to hold the line on races and junk. Asking
      // for the look already worn is fine and just rebroadcasts.
      if (player.isBot) return fail(player, 'Bots keep the look they were seated in.');
      if (room.phase !== 'lobby') return fail(player, 'Looks can change in the lobby, not during a game.');
      const avatar = cleanAvatar(msg.avatar);
      if (!avatar) return fail(player, 'Pick a look from the table.');
      if (room.players.some(p => p !== player && p.avatar === avatar)) return fail(player, 'That look is taken at this table.');
      player.avatar = avatar;
      broadcast(room);
      break;
    }
    case 'addBot': {
      if (!isHost(room, player)) return fail(player, 'Only the host can seat a bot.');
      if (room.phase !== 'lobby') return fail(player, 'Bots take their seats in the lobby.');
      if (room.players.length >= 4) return fail(player, 'The table is full. Four seats, that is everybody.');
      room.players.push(makeBot(room));
      broadcast(room);
      break;
    }
    case 'removeBot': {
      if (!isHost(room, player)) return fail(player, 'Only the host can unseat a bot.');
      if (room.phase !== 'lobby') return fail(player, 'Bots leave from the lobby, not mid-game.');
      const idx = room.players.findIndex(p => p.id === msg.playerId && p.isBot);
      if (idx < 0) return fail(player, 'That seat is not a bot.');
      const [bot] = room.players.splice(idx, 1);
      if (bot._botTimer) clearTimeout(bot._botTimer);
      broadcast(room);
      break;
    }
    case 'startGame': {
      if (!isHost(room, player)) return fail(player, 'Only the host can start the game.');
      if (room.phase !== 'lobby' && room.phase !== 'gameOver') return fail(player, 'Game already running.');
      while (room.players.length < 4) room.players.push(makeBot(room)); // bots fill empty seats
      startGame(room);
      break;
    }
    case 'blindDeclare': {
      if (room.phase !== 'blind') return fail(player, 'Blind bids are only called before anyone looks at their cards.');
      if (player.blindDecision === 'look') return fail(player, 'You already looked at your cards. Blind is off the table for you this hand.');
      if (player.blindDecision !== 'pending') return fail(player, 'Blind is not open to you on this hand.');
      const team = teamOf(seat);
      if (room.teamBlind[team]) return fail(player, 'Your team already has a blind bid this hand.');
      const v = msg.value | 0;
      if (v < 6 || v > 10) return fail(player, 'Blind bids run from 6 to 10 books.');
      // A blind bid is a TEAM bid: this number is the team's whole target.
      // The declarer becomes the team's bidder of record, and the partner
      // is covered: they place no bid of their own this hand.
      room.teamBlind[team] = { value: v, declarerSeat: seat };
      player.bid = { kind: 'blind', value: v };
      room.bids[seat] = player.bid;
      player.blindDecision = 'blind';
      const mateSeat = (seat + 2) % 4;
      const mate = room.players[mateSeat];
      mate.bid = { kind: 'blindCovered' };
      room.bids[mateSeat] = mate.bid;
      if (mate.blindDecision === 'pending') mate.blindDecision = 'covered';
      if (!checkBlindDone(room)) broadcast(room);
      break;
    }
    case 'blindLook': {
      if (room.phase !== 'blind') return fail(player, 'There is no blind call to make right now.');
      if (player.blindDecision !== 'pending') return fail(player, 'You already made your blind call for this hand.');
      player.blindDecision = 'look';
      if (!checkBlindDone(room)) broadcast(room);
      break;
    }
    case 'bid': {
      if (room.phase !== 'bidding') return fail(player, 'Bidding is not open right now.');
      if (room.bidTurn !== seat) return fail(player, 'Not your bid yet.');
      if (player.bid) return fail(player, 'You already bid this hand.');
      const bid = G.parseBid(msg);
      if (!bid) return fail(player, 'Bid 1 to 13, Nil, or 2 and a Possible.');
      if (bid.kind === 'num' && bid.value > player.hand.length) return fail(player, 'You cannot bid more books than you hold cards.');
      player.bid = bid;
      room.bids[seat] = bid;
      // Advance to the next player who has not bid; four bids end the phase.
      if (room.players.every(p => p.bid)) { finishBidding(room); break; }
      let next = seat;
      do { next = (next + 1) % 4; } while (room.players[next].bid);
      room.bidTurn = next;
      broadcast(room);
      break;
    }
    case 'kittyDiscard': {
      if (room.phase !== 'kitty') return fail(player, 'No kitty exchange right now.');
      if (G.kittyMode(room.settings) === 'dealer') return fail(player, 'This table runs the dealer kitty trade. There is no 4 card put back here.');
      if (room.kittyWinnerIdx !== seat) return fail(player, 'The kitty is not yours to work on this hand.');
      const need = G.kittySizeFor(room.settings);
      const ids = Array.isArray(msg.cardIds) ? msg.cardIds : [];
      if (ids.length !== need || new Set(ids).size !== need) return fail(player, `Pick exactly ${need} cards to put back.`);
      const picked = ids.map(id => player.hand.find(c => c.id === id));
      if (picked.some(c => !c)) return fail(player, 'One of those cards is not in your hand.');
      player.hand = player.hand.filter(c => !ids.includes(c.id));
      room.kitty = [];
      beginPlay(room);
      break;
    }
    case 'kittySwap': {
      // Dealer's Kitty trade: before bidding, the dealer may swap 0, 1,
      // or 2 cards from his hand for kitty cards. The cards he gives up
      // become the buried kitty, face down and out of the hand.
      if (room.phase !== 'kitty') return fail(player, 'No kitty exchange right now.');
      if (G.kittyMode(room.settings) !== 'dealer') return fail(player, 'Only a Dealer\u2019s Kitty table trades cards with the kitty.');
      if (room.kittyWinnerIdx !== seat || seat !== room.dealerIdx) return fail(player, 'The dealer works this kitty.');
      const ids = Array.isArray(msg.cardIds) ? msg.cardIds : [];
      if (ids.length > room.kitty.length || new Set(ids).size !== ids.length) return fail(player, `Trade 0, 1, or ${room.kitty.length} cards from your hand.`);
      const picked = ids.map(id => player.hand.find(c => c.id === id));
      if (picked.some(c => !c)) return fail(player, 'One of those cards is not in your hand.');
      const taken = room.kitty.slice(0, ids.length);
      room.kitty = picked.concat(room.kitty.slice(ids.length));
      player.hand = player.hand.filter(c => !ids.includes(c.id)).concat(taken);
      proceedAfterDealerKitty(room);
      break;
    }
    case 'playCard': {
      if (room.phase !== 'playing') return fail(player, 'No trick in play right now.');
      if (room.currentTurn !== seat) return fail(player, 'Not your turn.');
      const card = player.hand.find(c => c.id === msg.cardId);
      if (!card) return fail(player, 'That card is not in your hand.');
      const legalIds = legalIdsFor(room, player);
      if (!legalIds.includes(card.id)) {
        const led = room.trick.length ? G.effectiveSuit(room.trick[0].card, room.settings) : null;
        return fail(player, led ? 'You have to follow suit if you can.' : 'Spades are not broken yet. You cannot lead them.');
      }
      // Secret renege record for this play: on a led trick, whether the
      // player still held the led suit as the card left their hand, and
      // one held card's label (named only if a call out is later proven;
      // that moment has passed by then). Recorded on every play; it is
      // only ever read when Renege Call Outs are on.
      const record = { seat, card, renege: false, heldCardLabel: null };
      if (room.trick.length > 0) {
        const ledSuit = G.effectiveSuit(room.trick[0].card, room.settings);
        const held = player.hand.filter(c => G.effectiveSuit(c, room.settings) === ledSuit);
        record.heldCardLabel = held.length ? held[0].label : null;
        record.renege = held.length > 0 && G.effectiveSuit(card, room.settings) !== ledSuit;
      }
      room.trickRecords.push(record);
      player.hand = player.hand.filter(c => c.id !== card.id);
      if (room.trick.length === 0 && G.isTrump(card, room.settings)) room.spadesBroken = true;
      room.trick.push({ playerIdx: seat, card });
      if (room.trick.length === 4) { completeTrick(room); break; }
      room.currentTurn = (seat + 1) % 4;
      broadcast(room);
      break;
    }
    case 'nextHand': {
      if (!isHost(room, player)) return fail(player, 'Only the host can deal the next hand.');
      if (room.phase !== 'handEnd') return fail(player, 'This hand is not scored yet.');
      // Dealing the next hand makes the scored hand final: settle its
      // career stats now, before startHand resets the hand's records.
      finalizeHandStats(room);
      room.dealerIdx = room.dealerIdx; // startHand advances it
      startHand(room);
      break;
    }
    case 'playAgain': {
      if (!isHost(room, player)) return fail(player, 'Only the host can restart.');
      if (room.phase !== 'gameOver') return fail(player, 'The game is not over yet.');
      for (const p of room.players) { p.hand = []; p.bid = null; p.tricks = 0; p.blindDecision = 'none'; }
      room.teamBlind = [null, null]; room.blindEligible = [false, false];
      room.roundsWon = [0, 0]; room.gameOverReason = null;
      room.winnerTeam = null; room.lastHand = null; room.phase = 'lobby';
      broadcast(room);
      break;
    }
    default:
      fail(player, 'Unknown message.');
  }
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // The table claims /table and below. The root redirects there too (the
  // table is the front door since Dec 26 2026); Classic lives at /classic.
  if (handleTable(req, res, url)) return;
  if (url.pathname === '/stats') {
    const key = process.env.STATS_KEY;
    if (req.method !== 'GET' || !key || url.searchParams.get('key') !== key) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return res.end(activity.html(rooms.size));
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
  }
  // Front door: the root sends everyone to the over-shoulder table, query
  // string carried along. Classic keeps its own stable address below, so
  // the table page's Classic button and old hands still land on it.
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(302, { Location: '/table/' + url.search, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (url.pathname === '/classic') {
    fs.readFile(path.join(__dirname, 'public', 'index.html'), (err, data) => {
      if (err) { res.writeHead(500); return res.end('client missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  // Cast portraits for the client medallions: exact file names only.
  const CHAR_FILES = new Set(['char-host-final.webp', 'char-peaches-final.webp', 'char-bertha-final.webp', 'char-junebug-final.webp']);
  if (url.pathname.startsWith('/characters/') && CHAR_FILES.has(url.pathname.slice('/characters/'.length))) {
    fs.readFile(path.join(__dirname, 'public', url.pathname), (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=86400' });
      res.end(data);
    });
    return;
  }
  // The music player script: one fixed file, served like the page.
  if (url.pathname === '/music-player.js') {
    fs.readFile(path.join(__dirname, 'public', 'music-player.js'), (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      res.end(data);
    });
    return;
  }
  // The sound prompt script: the first-arrival music and effects
  // question, shared by both pages the same way, one fixed file.
  if (url.pathname === '/sound-prompt.js') {
    fs.readFile(path.join(__dirname, 'public', 'sound-prompt.js'), (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      res.end(data);
    });
    return;
  }
  // Autos Poiema music files. Names are strict (lowercase slug plus
  // .mp3) so the route can never be walked into another directory, and
  // the file must exist in public/music. Range requests are honored so
  // browsers stream the songs progressively instead of downloading a
  // whole track before the first note plays.
  if (url.pathname.startsWith('/music/')) {
    const name = url.pathname.slice('/music/'.length);
    if (!/^[a-z0-9][a-z0-9-]*\.mp3$/.test(name)) { res.writeHead(404); return res.end('not found'); }
    const filePath = path.join(__dirname, 'public', 'music', name);
    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) { res.writeHead(404); return res.end('not found'); }
      const range = req.headers.range;
      const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
        if (start > end || start >= stat.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          return res.end();
        }
        res.writeHead(206, {
          'Content-Type': 'audio/mpeg',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Cache-Control': 'public, max-age=86400'
        });
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Accept-Ranges': 'bytes',
        'Content-Length': stat.size,
        'Cache-Control': 'public, max-age=86400'
      });
      fs.createReadStream(filePath).pipe(res);
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  activity.connect();
  let room = null, player = null;
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    try {
      if (msg.type === 'create') {
        player = makePlayer(msg.name);
        player.avatar = avatarForNewSeat([], msg.avatar);
        attachPlayerId(player, msg.playerId);
        room = makeRoom(player);
        player.ws = ws; player.connected = true;
        activity.count('humanJoins');
        send(player, { type: 'joined', code: room.code, playerId: player.id, token: player.token, isHost: true });
        broadcast(room);
        return;
      }
      if (msg.type === 'join') {
        const target = rooms.get(String(msg.code || '').toUpperCase());
        if (!target) { ws.send(JSON.stringify({ type: 'error', message: 'Room not found. Check the code.' })); return; }
        room = target;
        touchRoom(room);
        let seatPlayer = null;
        if (msg.token) seatPlayer = room.players.find(p => p.token === msg.token);
        if (!seatPlayer && msg.name) seatPlayer = room.players.find(p => !p.connected && !p.isBot && p.name.toLowerCase() === String(msg.name).toLowerCase());
        if (seatPlayer) {
          // A reclaimed seat keeps its look. Whatever avatar the client
          // sent this time is ignored, so a reconnect can never steal a
          // look or shuffle faces mid room.
          player = seatPlayer;
          if (msg.playerId) attachPlayerId(player, msg.playerId);
          player.ws = ws; player.connected = true;
          activity.count('humanJoins');
          send(player, { type: 'joined', code: room.code, playerId: player.id, token: player.token, isHost: isHost(room, player), rejoined: true });
          broadcast(room);
          return;
        }
        if (room.phase !== 'lobby') { ws.send(JSON.stringify({ type: 'error', message: 'That game already started. Rejoin with the same name to reclaim your seat.' })); return; }
        if (room.players.length >= 4) { ws.send(JSON.stringify({ type: 'error', message: 'That room is full (4 players).' })); return; }
        player = makePlayer(msg.name);
        // First come keeps the look. A taken, invalid, or missing ask
        // (older clients send none) seats the player in the first free
        // look instead of refusing the join.
        player.avatar = avatarForNewSeat(room.players, msg.avatar);
        attachPlayerId(player, msg.playerId);
        player.ws = ws; player.connected = true;
        room.players.push(player);
        activity.count('humanJoins');
        send(player, { type: 'joined', code: room.code, playerId: player.id, token: player.token, isHost: false });
        broadcast(room);
        return;
      }
      if (!room || !player) { ws.send(JSON.stringify({ type: 'error', message: 'Join a room first.' })); return; }
      handleMessage(room, player, msg);
    } catch (e) {
      console.error('message error', e);
      if (player) fail(player, 'Something went wrong with that move.');
    }
  });
  ws.on('close', () => {
    activity.disconnect();
    if (room && player) {
      player.connected = false; player.ws = null;
      touchRoom(room);
      broadcast(room);
    }
  });
});

setInterval(() => { for (const client of wss.clients) { try { client.ping(); } catch {} } }, 30000);
// Room expiration sweep: only rooms with zero humans connected can
// expire, and only once their idle window has passed (lobby rooms get
// ROOM_IDLE_LOBBY_MS, games in progress or finished get
// ROOM_IDLE_GAME_MS, both counted from the last human activity).
const sweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (connectedHumans(room) > 0) continue;
    const limit = room.phase === 'lobby' ? ROOM_IDLE_LOBBY_MS : ROOM_IDLE_GAME_MS;
    if (now - room.lastActivity >= limit) {
      if (room.trickTimer) clearTimeout(room.trickTimer);
      for (const p of room.players) if (p._botTimer) clearTimeout(p._botTimer);
      rooms.delete(code);
    }
  }
}, ROOM_SWEEP_MS);
if (sweepTimer.unref) sweepTimer.unref();

server.listen(PORT, () => { console.log(`2 and a Possible server listening on port ${PORT}`); });
