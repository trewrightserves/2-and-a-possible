/*
 * cards.js: the readable deck, drawn in code to match the Blender v2 cards.
 *
 * Parts: suit shapes, pip layouts, court ornament, and one cached canvas per card.
 * How to test: open the table and check every rank at phone size, plus screenshots.
 *
 * Module purpose: draw exact ranks and suits with no bought art and no image model.
 * Flow: the scene and the hand fan both ask for a card canvas by engine card id.
 * Invariants: corner rank and suit stay large, red suits are red, spades and
 * clubs are near black, and a card is drawn once then cached.
 * Test location: test/table-integration-test.js checks the deck ids this module must cover.
 */

// J is a joker. It trumps as a spade, so its glyph is the spade on purpose.
export const SUIT_GLYPH = { S: '♠', H: '♥', D: '♦', C: '♣', J: '♠' };
const CARD_W = 360;
const CARD_H = 504;
const RED = '#b4232a';
const BLACK = '#17202b';
const GOLD = '#c9973f';
const cache = new Map();

// Pip positions as fractions of the card, the classic readable layouts.
const PIPS = {
  2: [[.5, .18], [.5, .82]],
  3: [[.5, .18], [.5, .5], [.5, .82]],
  4: [[.3, .2], [.7, .2], [.3, .8], [.7, .8]],
  5: [[.3, .2], [.7, .2], [.5, .5], [.3, .8], [.7, .8]],
  6: [[.3, .18], [.7, .18], [.3, .5], [.7, .5], [.3, .82], [.7, .82]],
  7: [[.3, .18], [.7, .18], [.5, .34], [.3, .5], [.7, .5], [.3, .82], [.7, .82]],
  8: [[.3, .16], [.7, .16], [.3, .38], [.7, .38], [.3, .62], [.7, .62], [.3, .84], [.7, .84]],
  9: [[.3, .15], [.7, .15], [.3, .36], [.7, .36], [.5, .5], [.3, .64], [.7, .64], [.3, .85], [.7, .85]],
  10: [[.3, .14], [.7, .14], [.5, .26], [.3, .38], [.7, .38], [.3, .62], [.7, .62], [.5, .74], [.3, .86], [.7, .86]],
};

/* Purpose: turn an engine rank number into the letter or number a player reads. */
export function rankText(rank) {
  return { 0: 'Joker', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' }[rank] || String(rank);
}

/* Purpose: trace a rounded rectangle path, the card body and its inner frame. */
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* Purpose: draw one suit glyph centered at a point, optionally upside down. */
function glyph(ctx, suit, x, y, size, color, flipped = false) {
  ctx.save();
  ctx.translate(x, y);
  if (flipped) ctx.rotate(Math.PI);
  ctx.fillStyle = color;
  ctx.font = `${size}px Georgia, "Times New Roman", serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(SUIT_GLYPH[suit], 0, size * 0.04);
  ctx.restore();
}

/* Purpose: draw a corner index, rank over suit, big enough to read in a fan. */
function corner(ctx, card, color, flipped) {
  ctx.save();
  if (flipped) { ctx.translate(CARD_W, CARD_H); ctx.rotate(Math.PI); }
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const rank = rankText(card.rank);
  // Big and tight to the left edge: a phone fan exposes the left strip of a
  // card and the top of a back tier card, so rank and suit live in both.
  ctx.font = `700 ${rank === '10' ? 58 : 72}px Georgia, "Times New Roman", serif`;
  ctx.fillText(rank, 44, 46);
  glyph(ctx, card.suit, 44, 104, 58, color);
  ctx.restore();
}

/* Purpose: draw the gold court frame and crown ticks from the v2 deck. */
function courtFrame(ctx) {
  ctx.strokeStyle = GOLD;
  ctx.lineWidth = 4;
  roundRect(ctx, 74, 62, CARD_W - 148, CARD_H - 124, 18);
  ctx.stroke();
  ctx.lineWidth = 1.6;
  roundRect(ctx, 86, 74, CARD_W - 172, CARD_H - 148, 14);
  ctx.stroke();
  ctx.fillStyle = GOLD;
  for (const x of [128, 180, 232]) {
    ctx.beginPath();
    ctx.moveTo(x, 92); ctx.lineTo(x + 15, 122); ctx.lineTo(x - 15, 122);
    ctx.closePath(); ctx.fill();
    ctx.beginPath();
    ctx.moveTo(x, CARD_H - 92); ctx.lineTo(x + 15, CARD_H - 122); ctx.lineTo(x - 15, CARD_H - 122);
    ctx.closePath(); ctx.fill();
  }
}

/* Purpose: name the joker a card is, BIG or LITTLE, or null for a plain card.
 * The engine sends card.joker with id BIG or LITTLE, suit J, rank 0. Reading
 * the id as a fallback keeps the face right even if a caller trims fields. */
function jokerName(card) {
  if (!card.joker && card.suit !== 'J') return null;
  const name = String(typeof card.joker === 'string' ? card.joker : card.id || '').toUpperCase();
  return name.includes('LITTLE') || name.includes('LIL') ? 'LITTLE' : 'BIG';
}

/* Purpose: draw letters straight down a card edge, the way real jokers do.
 * A fan only shows a thin strip of each card, so the name has to live in
 * that strip, not just in the middle where the next card covers it. */
function edgeWord(ctx, word, x, y, size, color, flipped) {
  ctx.save();
  if (flipped) { ctx.translate(CARD_W, CARD_H); ctx.rotate(Math.PI); }
  ctx.fillStyle = color;
  ctx.font = `700 ${size}px Georgia, "Times New Roman", serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  [...word].forEach((letter, i) => ctx.fillText(letter, x, y + i * size * 1.08));
  ctx.restore();
}

/* Purpose: draw a full joker face. Big is gold and oxblood, Little is slate
 * and silver, and both carry a black spade because both trump. No jester
 * clip art: big honest type reads faster at phone size than a tiny figure. */
function jokerFace(ctx, name) {
  const big = name === 'BIG';
  const ink = big ? '#5c171c' : '#26313d';
  const metal = big ? GOLD : '#8d97a3';
  ctx.strokeStyle = metal;
  ctx.lineWidth = 7;
  roundRect(ctx, 16, 16, CARD_W - 32, CARD_H - 32, 24);
  ctx.stroke();
  ctx.lineWidth = 1.8;
  roundRect(ctx, 30, 30, CARD_W - 60, CARD_H - 60, 18);
  ctx.stroke();
  // Diamond lattice in the middle, faint, so the card feels printed and
  // not blank, while the type stays the loudest thing on it.
  ctx.save();
  roundRect(ctx, 78, 66, CARD_W - 156, CARD_H - 132, 16);
  ctx.clip();
  ctx.strokeStyle = big ? 'rgba(201,151,63,0.30)' : 'rgba(141,151,163,0.34)';
  ctx.lineWidth = 2;
  for (let d = -CARD_H; d < CARD_W + CARD_H; d += 34) {
    ctx.beginPath(); ctx.moveTo(d, 0); ctx.lineTo(d + CARD_H, CARD_H); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(d, 0); ctx.lineTo(d - CARD_H, CARD_H); ctx.stroke();
  }
  ctx.restore();
  ctx.strokeStyle = metal;
  ctx.lineWidth = 3.4;
  roundRect(ctx, 78, 66, CARD_W - 156, CARD_H - 132, 16);
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = ink;
  ctx.font = '700 40px Georgia, "Times New Roman", serif';
  ctx.fillText('J O K E R', CARD_W / 2, 112);
  ctx.fillText('J O K E R', CARD_W / 2, CARD_H - 112);
  // The name is the rank here, so it gets rank size. LITTLE is longer and
  // sets smaller to stay inside the frame, still far bigger than a pip.
  ctx.font = `700 ${big ? 118 : 66}px Georgia, "Times New Roman", serif`;
  ctx.fillText(name, CARD_W / 2, CARD_H / 2 - 58);
  glyph(ctx, 'S', CARD_W / 2, CARD_H / 2 + 62, 132, BLACK);
  ctx.fillStyle = metal;
  for (const x of [128, 180, 232]) { // crown ticks, same family as the courts
    ctx.beginPath();
    ctx.moveTo(x, 140); ctx.lineTo(x + 13, 166); ctx.lineTo(x - 13, 166);
    ctx.closePath(); ctx.fill();
  }
  // Fan strip: black spade, then the name down the edge, both corners.
  for (const flipped of [false, true]) {
    ctx.save();
    if (flipped) { ctx.translate(CARD_W, CARD_H); ctx.rotate(Math.PI); }
    glyph(ctx, 'S', 46, 52, 58, BLACK);
    ctx.restore();
    edgeWord(ctx, name, 46, 112, big ? 38 : 32, ink, flipped);
  }
}

/* Purpose: mark a deuce the engine says is trump with a gold spade badge.
 * This module does not know the house settings, so it never guesses: only
 * a non-spade deuce carrying card.trump earns the badge. A plain 2 of
 * spades already says trump with its own suit. */
function trumpBadge(ctx) {
  ctx.beginPath();
  ctx.arc(CARD_W / 2, CARD_H / 2, 46, 0, Math.PI * 2);
  ctx.fillStyle = GOLD;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#8a6524';
  ctx.stroke();
  glyph(ctx, 'S', CARD_W / 2, CARD_H / 2 + 2, 62, BLACK);
}

/* Purpose: draw and cache one full card face canvas for an engine card. */
export function cardCanvas(card) {
  const joker = jokerName(card);
  const badged = !joker && card.rank === 2 && card.suit !== 'S' && Boolean(card.trump);
  // The badge rides in the cache key: a deuce first drawn plain in the fan
  // must not serve its plain face again when the trick says it is trump.
  const cacheKey = badged ? `${card.id}:trump` : card.id;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const canvas = document.createElement('canvas');
  canvas.width = CARD_W; canvas.height = CARD_H;
  const ctx = canvas.getContext('2d');
  const color = (card.suit === 'H' || card.suit === 'D') ? RED : BLACK;
  const shade = ctx.createLinearGradient(0, 0, CARD_W, CARD_H);
  shade.addColorStop(0, '#fffdf6'); shade.addColorStop(1, '#efe7d6');
  roundRect(ctx, 3, 3, CARD_W - 6, CARD_H - 6, 30);
  ctx.fillStyle = shade; ctx.fill();
  ctx.strokeStyle = '#b8ab90'; ctx.lineWidth = 3; ctx.stroke();
  if (joker) {
    jokerFace(ctx, joker);
    cache.set(cacheKey, canvas);
    return canvas;
  }
  if (card.rank >= 11) {
    courtFrame(ctx);
    ctx.fillStyle = color;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '700 190px Georgia, "Times New Roman", serif';
    ctx.fillText(rankText(card.rank), CARD_W / 2, CARD_H / 2 - 34);
    glyph(ctx, card.suit, CARD_W / 2, CARD_H / 2 + 104, 104, color);
  } else {
    for (const [fx, fy] of PIPS[card.rank] || []) {
      glyph(ctx, card.suit, fx * CARD_W, fy * CARD_H, 82, color, fy > 0.55);
    }
  }
  if (badged) trumpBadge(ctx);
  corner(ctx, card, color, false);
  corner(ctx, card, color, true);
  cache.set(cacheKey, canvas);
  return canvas;
}

/* Purpose: give the hand fan a data URL for the same cached card face. */
export function cardImageUrl(card) {
  const canvas = cardCanvas(card);
  if (!canvas.dataset.url) canvas.dataset.url = canvas.toDataURL('image/png');
  return canvas.dataset.url;
}
