/*
 * bots.js: the bot players for 2 and a Possible.
 *
 * Parts: personalities and names, hand strength and bidding, the public
 * table reading, lead and follow judgment, blind calls, and kitty work.
 * How to test: node test/jjdd-bots-test.js for scenarios, and
 * node test/bot-simulation.js for seeded strength numbers.
 *
 * Module purpose: give every bot seat believable Spades judgment from its
 * own hand and the public table only. All ranking comes from game.js, so
 * the JJDD deuce order, jokers, legal cards, and trick winner can never
 * drift from the real rules here.
 * Flow: the server or solo table passes a hand, the live trick, and public
 * context (bids, books, scores, bags, completed tricks). The bot reads what
 * its team still needs, who is on Nil, which cards are already gone, and
 * who has shown a void, then leads or follows from that reading.
 * Invariants: hidden hands never reach this module. A card counts as seen
 * only when this bot holds it, it sits in the live trick, or it was played
 * in a completed trick. Old callers that pass no context still get legal,
 * sensible play. Personalities shade the same judgment. They do not get
 * separate rules or extra information.
 * Test location: test/jjdd-bots-test.js and test/bot-simulation.js.
 */
'use strict';

const {
  buildDeck, effectiveSuit, isTrump, trumpPower, legalCards, trickWinner, bidValue,
} = require('./game');

const PERSONALITIES = {
  steady: { key: 'steady', label: 'Steady Eddie', blurb: 'Bids what the hand shows, not a trick more.' },
  bold: { key: 'bold', label: 'Bold Talker', blurb: 'Talks big at the table and bids like it.' },
  quiet: { key: 'quiet', label: 'Quiet Storm', blurb: 'Says little, cuts hard, keeps the Ace late.' },
  wildcard: { key: 'wildcard', label: 'Wild Card', blurb: 'Might bid Nil with a King of Spades. Might not.' },
};
const PERSONALITY_ORDER = ['steady', 'bold', 'quiet', 'wildcard'];
const BOT_NAMES = [
  'Uncle June Bug',
  'Auntie Bertha',
  'Cousin Peaches',
  'Deacon Earl',
  'Miss Tootie',
  'PawPaw Slim',
  'Cousin Skeeter',
  'Big Mama Rose',
];

const SEAT_COUNT = 4;
// Ranks, named so the judgment below reads like the table talks.
const JACK = 11;
const QUEEN = 12;
const KING = 13;
const ACE = 14;
// A trump at King power or better, jokers and JJDD deuces included, is a
// control card. Burning one needs a reason, not just a trick in front of it.
const HIGH_TRUMP_POWER = KING;
// Bags this close to the ten bag penalty make an extra book a real cost.
const BAG_DANGER = 7;
// With this few tricks left, held winners get cashed before they die in hand.
const LATE_TRICKS = 5;

/* Purpose: group a hand by the suit each card counts as, so a JJDD deuce
 * sits with the spades where it plays. */
function byEffectiveSuit(hand, settings) {
  const bySuit = {};
  for (const card of hand) {
    const suit = effectiveSuit(card, settings);
    bySuit[suit] = bySuit[suit] || [];
    bySuit[suit].push(card);
  }
  return bySuit;
}

/*
 * Purpose: rough trick expectation for one hand.
 * High trump and plain Aces carry the count. Kings and Queens count for part
 * of a book, more when the cards above them are in the same hand. Long trump
 * and short side suits add ruffs, capped by the trump actually held, because
 * a void with no spades is just a void. The old count priced an average hand
 * near two books, which is why the bots underbid and ate sandbags. An
 * average hand should read near three.
 */
function estimateTricks(hand, settings) {
  const bySuit = byEffectiveSuit(hand, settings);
  const trump = bySuit.S || [];
  // JJDD puts sixteen cards in trump and four of them over the Ace, and
  // the dealer's kitty jokers lean the same way. The
  // books do not multiply, they move: plain honors get cut more often and
  // trump length starts paying one card later.
  const jjdd = Boolean(settings && (settings.jjdd || settings.kitty === 'dealer'));
  let est = 0;
  for (const card of trump) {
    const power = trumpPower(card, settings);
    if (power > ACE) est += 1; // jokers and JJDD deuces
    else if (power === ACE) est += jjdd ? 0.65 : 0.95;
    else if (power === KING) est += jjdd ? 0.4 : 0.75;
    else if (power === QUEEN) est += jjdd ? 0.2 : 0.5;
    else if (power === JACK) est += jjdd ? 0.1 : 0.35;
    else if (power === 10) est += jjdd ? 0.05 : 0.25;
  }
  // Trump past the table average usually ruffs or draws its way into a book.
  est += Math.max(0, trump.length - (jjdd ? 4 : 3)) * (jjdd ? 0.55 : 0.7);
  let ruffs = 0;
  for (const suit of ['H', 'D', 'C']) {
    const cards = bySuit[suit] || [];
    const ranks = new Set(cards.map((c) => c.rank));
    if (ranks.has(ACE)) est += jjdd ? 0.72 : 0.95;
    if (ranks.has(KING)) est += ranks.has(ACE) ? 0.8 : cards.length >= 2 ? (jjdd ? 0.35 : 0.6) : 0.15;
    if (ranks.has(QUEEN)) {
      if (ranks.has(ACE) && ranks.has(KING)) est += 0.6;
      else if (cards.length >= 3 && (ranks.has(ACE) || ranks.has(KING))) est += 0.4;
      else if (cards.length >= 3) est += 0.25;
      else if (cards.length === 2) est += 0.1;
    }
    if (ranks.has(JACK) && cards.length >= 4) est += 0.15;
    if (cards.length >= 5) est += 0.25; // a long suit sometimes runs one late
    if (cards.length === 0) ruffs += 0.8;
    else if (cards.length === 1) ruffs += 0.4;
    else if (cards.length === 2 && trump.length >= 4) ruffs += 0.15;
  }
  // Ruffs need trump to spend, and the high trump is already counted above.
  est += Math.min(ruffs, Math.max(0, trump.length - 1) * 0.7);
  return est;
}

/*
 * Purpose: say whether a hand can honestly try Nil.
 * No Aces, no joker or JJDD deuce, no high trump, and every suit needs low
 * cover under its highest card. A lone Queen is a book waiting to happen.
 * Wild Card accepts one more danger than the others, which is the character,
 * not a different rule book.
 */
function nilLooksPossible(personalityKey, hand, settings) {
  const bySuit = byEffectiveSuit(hand, settings);
  let dangers = 0;
  for (const card of hand) {
    if (card.joker || trumpPower(card, settings) > ACE) return false;
    if (!isTrump(card, settings) && card.rank === ACE) return false;
    if (isTrump(card, settings) && trumpPower(card, settings) >= QUEEN) dangers += 2;
  }
  for (const suit of ['S', 'H', 'D', 'C']) {
    const cards = bySuit[suit] || [];
    if (!cards.length) continue;
    const highest = Math.max(...cards.map((c) => (suit === 'S' ? trumpPower(c, settings) : c.rank)));
    const lowCover = cards.filter((c) => c.rank <= 5 && !c.joker).length;
    if (highest >= KING && lowCover < 2) dangers += 2;
    else if (highest >= QUEEN && lowCover < 1) dangers += 2;
    else if (highest >= JACK && cards.length < 3) dangers += 1;
  }
  return dangers <= (personalityKey === 'wildcard' ? 2 : 0);
}

/*
 * Purpose: pick this bot's bid.
 * context is public table state when the caller has it: seat, bids already
 * made, scores, and bags. A partner already on Nil means cover books land
 * here and a second Nil is off the table. Bags near the penalty shade the
 * bid up, because bidding the book is cheaper than bagging it. A table that
 * has already bid the whole hand shades a late bid down.
 */
function chooseBid(personalityKey, hand, settings, rng = Math.random, context = null) {
  const est = estimateTricks(hand, settings);
  const bids = context && Array.isArray(context.bids) ? context.bids : [];
  const seat = context && Number.isInteger(context.seat) ? context.seat : null;
  const partnerBid = seat === null ? null : bids[(seat + 2) % SEAT_COUNT];
  const partnerNil = Boolean(partnerBid && partnerBid.kind === 'nil');
  // Nil first, and only on a hand built for it. Covering a partner Nil and
  // bidding Nil at the same time helps nobody.
  if (!partnerNil && est < 1.1 && nilLooksPossible(personalityKey, hand, settings)
    && rng() < (personalityKey === 'wildcard' ? 0.85 : 0.65)) {
    return { kind: 'nil' };
  }
  let shaded = est;
  // Sixteen trump swing a hand harder, so a JJDD bid leaves a little room.
  if (settings && settings.jjdd) shaded -= 0.2;
  if (personalityKey === 'bold') shaded += 0.6;
  if (personalityKey === 'quiet') shaded -= 0.3;
  if (personalityKey === 'wildcard') shaded += rng() * 1.6 - 0.6;
  if (partnerNil) shaded += 0.5; // cover tricks come to the partner who can win
  if (seat !== null && context && Array.isArray(context.bags)
    && context.bags[seat % 2] >= BAG_DANGER) shaded += 0.5;
  const bidSoFar = bids.reduce((sum, bid) => sum + bidValue(bid), 0);
  const biddersSoFar = bids.filter(Boolean).length;
  // Thirteen books exist. When the table has already claimed nearly all of
  // them, the last hand to speak is usually the one that gets set.
  if (biddersSoFar === 3 && bidSoFar + shaded > hand.length + 1) shaded -= 1;
  // Round a little conservatively. A set costs ten a book, a bag costs one,
  // so the tie goes to the smaller bid.
  let value = Math.floor(shaded + 0.15);
  value = Math.max(1, Math.min(hand.length, value));
  // The signature bid: a bot sitting on about 2 sometimes calls it by name.
  if (value === 2 && est >= 1.7 && est <= 2.8 && rng() < 0.35) return { kind: 'possible' };
  return { kind: 'num', value };
}

/* Purpose: plain spending cost of a card. Any trump costs more than any
 * plain card, and trump order is the engine order, deuce choice included. */
function cardCost(card, settings) {
  if (isTrump(card, settings)) return 100 + trumpPower(card, settings);
  return card.rank;
}

/* Purpose: strength inside the suit a card counts as. */
function suitStrength(card, settings) {
  return isTrump(card, settings) ? trumpPower(card, settings) : card.rank;
}

/*
 * Purpose: read the public table once, so lead and follow judgment share it.
 * Returns bids and books by seat, what each team still needs, who is live on
 * Nil, every card this bot has seen, and the voids other seats have shown by
 * playing off suit. A missing context reads as a hand with no bids, which
 * keeps old callers playing for books.
 */
function readTable(hand, plays, settings, mySeat, context) {
  const bids = context && Array.isArray(context.bids) ? context.bids : [null, null, null, null];
  const books = context && Array.isArray(context.books) ? context.books : [0, 0, 0, 0];
  const bags = context && Array.isArray(context.bags) ? context.bags : [0, 0];
  const playedTricks = context && Array.isArray(context.playedTricks) ? context.playedTricks : [];
  const partnerSeat = (mySeat + 2) % SEAT_COUNT;
  const team = mySeat % 2;
  const teamBid = bidValue(bids[mySeat]) + bidValue(bids[partnerSeat]);
  const oppSeats = [1, 3].map((step) => (mySeat + step) % SEAT_COUNT);
  const oppBid = oppSeats.reduce((sum, seat) => sum + bidValue(bids[seat]), 0);
  const teamBooks = books[mySeat] + books[partnerSeat];
  const oppBooks = oppSeats.reduce((sum, seat) => sum + books[seat], 0);
  const hasBids = bids.some(Boolean) && !(context && context.selfBidHand);
  const seen = new Set(hand.map((c) => c.id));
  const voids = [new Set(), new Set(), new Set(), new Set()];
  for (const trick of playedTricks) {
    const trickPlays = trick.plays || [];
    if (!trickPlays.length) continue;
    const ledSuit = effectiveSuit(trickPlays[0].card, settings);
    for (const play of trickPlays) {
      seen.add(play.card.id);
      // Playing off suit in the open shows a void, the same read a person makes.
      if (effectiveSuit(play.card, settings) !== ledSuit) voids[play.playerIdx].add(ledSuit);
    }
  }
  for (const play of plays) seen.add(play.card.id);
  const liveNil = (seat) => Boolean(bids[seat] && bids[seat].kind === 'nil' && books[seat] === 0);
  const remaining = hand.length; // cards in hand, current trick included
  const needed = hasBids ? teamBid - teamBooks : remaining;
  const oppNeeded = hasBids ? oppBid - oppBooks : remaining;
  return {
    bids, books, bags, partnerSeat, oppSeats, team, hasBids, seen, voids,
    remaining, needed, oppNeeded,
    // Must win nearly everything left, so winners get spent now.
    urgent: hasBids && needed > 0 && needed >= remaining - 1,
    // Both bids home: another book is only a sandbag, so duck it.
    avoidBooks: hasBids && needed <= 0 && oppNeeded <= 0,
    bagsAtRisk: hasBids && needed <= 0
      && bags[team] + Math.max(0, teamBooks - teamBid) >= BAG_DANGER,
    ownNil: liveNil(mySeat),
    partnerNil: liveNil(partnerSeat),
    oppNilSeats: oppSeats.filter(liveNil),
    // The signature bid pays on personal books, so a short Possible wants one.
    possibleShort: Boolean(bids[mySeat] && bids[mySeat].kind === 'possible' && books[mySeat] < 2),
  };
}

/* Purpose: cards in the same suit, higher than this one, that this bot has
 * not seen. Kitty cards stay possible, because buried is not seen. */
function outstandingHigher(card, settings, read) {
  const suit = effectiveSuit(card, settings);
  return buildDeck(settings).filter((other) => effectiveSuit(other, settings) === suit
    && suitStrength(other, settings) > suitStrength(card, settings)
    && !read.seen.has(other.id));
}

/* Purpose: true when nothing unseen in the suit stands over this card. A
 * plain top card can still be cut, so callers check known voids too. */
function isTopOfSuit(card, settings, read) {
  return outstandingHigher(card, settings, read).length === 0;
}

/*
 * Purpose: pick the card to shed from a list.
 * Low plain cards go first, a short suit goes sooner when trump is held
 * because the void can ruff later, and Aces, Kings, and trump are kept.
 */
function shedCard(cards, hand, settings) {
  const bySuit = byEffectiveSuit(hand, settings);
  const holdsTrump = (bySuit.S || []).length > 0;
  const keepValue = (card) => {
    if (isTrump(card, settings)) return 200 + trumpPower(card, settings);
    let value = card.rank;
    if (card.rank === ACE) value = 80;
    else if (card.rank === KING) value = 45;
    else if (card.rank === QUEEN) value = 24;
    const length = (bySuit[effectiveSuit(card, settings)] || []).length;
    if (holdsTrump && length === 1 && card.rank < QUEEN) value -= 8;
    else if (holdsTrump && length === 2 && card.rank < QUEEN) value -= 3;
    return value;
  };
  return cards.slice().sort((a, b) => keepValue(a) - keepValue(b)
    || cardCost(a, settings) - cardCost(b, settings))[0];
}

/* Purpose: the legal cards that would be winning the trick right now,
 * cheapest first. The engine judges, so deuce order is never guessed here. */
function winningCards(legal, plays, settings, mySeat) {
  return legal
    .filter((card) => {
      const trial = plays.concat([{ playerIdx: mySeat, card }]);
      return trickWinner(trial, settings) === trial.length - 1;
    })
    .sort((a, b) => cardCost(a, settings) - cardCost(b, settings));
}

/*
 * Purpose: choose a lead.
 * Nil hands lead low and long. A partner on Nil gets a high cover lead. An
 * opponent on Nil gets a low card to sweat over. Normal hands cash plain
 * winners before they can be cut, lead a suit the partner has shown void in
 * so the partner can ruff, draw trump from real length, and otherwise lead
 * low from length instead of burning a middle card.
 */
function chooseLead(personalityKey, legal, hand, settings, mySeat, read, rng) {
  const plain = legal.filter((c) => !isTrump(c, settings));
  const trump = legal.filter((c) => isTrump(c, settings))
    .sort((a, b) => trumpPower(a, settings) - trumpPower(b, settings));
  const bySuit = byEffectiveSuit(hand, settings);
  const lowLead = (cards) => cards.slice().sort((a, b) => {
    // Low, and from length, so somebody else has to hold the high cards.
    const score = (c) => c.rank - (bySuit[effectiveSuit(c, settings)] || []).length;
    return score(a) - score(b);
  })[0];
  if (read.ownNil) return (plain.length ? lowLead(plain) : trump[0]).id;
  if (read.partnerNil) {
    // Top trump pulls the partner's danger spade out under cover. A plain
    // Ace does the same job in its suit. Anything high beats anything low.
    const topTrump = trump.length && isTopOfSuit(trump[trump.length - 1], settings, read)
      ? trump[trump.length - 1] : null;
    const ace = plain.find((c) => c.rank === ACE);
    if (topTrump) return topTrump.id;
    if (ace) return ace.id;
    const pool = plain.length ? plain : legal;
    return pool.slice().sort((a, b) => suitStrength(b, settings) - suitStrength(a, settings))[0].id;
  }
  if (read.oppNilSeats.length && plain.length) return lowLead(plain).id;
  if (read.avoidBooks) return shedCard(legal, hand, settings).id;
  if (!plain.length) {
    // Only trump left. High when books still matter, low when they do not.
    return (read.needed > 0 || read.oppNeeded > 0 ? trump[trump.length - 1] : trump[0]).id;
  }
  // Plain winners nobody has shown a void in. Quiet Storm keeps the Ace late
  // unless the hand is late or the books are owed now.
  const winners = plain.filter((card) => isTopOfSuit(card, settings, read)
    && !read.oppSeats.some((seat) => read.voids[seat].has(effectiveSuit(card, settings))));
  const cashNow = read.urgent || read.possibleShort || read.remaining <= LATE_TRICKS
    || personalityKey !== 'quiet';
  if (winners.length && cashNow) {
    // Cash from the shortest winner suit first. It is the one most likely
    // to be cut if the suit goes around again.
    return winners.slice().sort((a, b) => (bySuit[effectiveSuit(a, settings)] || []).length
      - (bySuit[effectiveSuit(b, settings)] || []).length)[0].id;
  }
  // The partner showed a void. Lead that suit low and let the partner ruff,
  // unless an opponent showed the same void and sits ready to overruff.
  const ruffLead = plain.filter((card) => {
    const suit = effectiveSuit(card, settings);
    return read.voids[read.partnerSeat].has(suit)
      && !read.oppSeats.some((seat) => read.voids[seat].has(suit));
  });
  if (ruffLead.length && read.needed > 0) return lowLead(ruffLead).id;
  // Real trump length with a control card can draw spades. Bold Talker does
  // it sooner, which is the character showing, not extra information.
  const trumpLength = (bySuit.S || []).length;
  if (trump.length && trumpLength >= (personalityKey === 'bold' ? 4 : 5)
    && trumpPower(trump[trump.length - 1], settings) >= HIGH_TRUMP_POWER
    && read.needed > 0) {
    return trump[trump.length - 1].id;
  }
  if (read.urgent && trump.length) return trump[trump.length - 1].id;
  // Wild Card sometimes fires a middle card just to hear the table react.
  if (personalityKey === 'wildcard' && rng() < 0.15) {
    const sorted = plain.slice().sort((a, b) => a.rank - b.rank);
    return sorted[Math.floor(sorted.length / 2)].id;
  }
  // Low from length, and not from a suit an opponent has shown void in when
  // another suit is available. That lead just hands them a cheap cut.
  const safe = plain.filter((card) => !read.oppSeats
    .some((seat) => read.voids[seat].has(effectiveSuit(card, settings))));
  return lowLead(safe.length ? safe : plain).id;
}

/*
 * Purpose: choose a card to follow with.
 * Nil comes first: duck under your own Nil with the highest card that still
 * loses, cover a partner Nil so the partner cannot be stuck with the book,
 * and never rescue an opponent Nil that is winning the trick. Normal play
 * respects position. Second hand plays low and lets the partner work, third
 * hand plays high enough to matter, last seat wins as cheap as the trick
 * allows, and a partner already winning is only overtaken when the card in
 * front is low and an opponent still sits behind it.
 */
function chooseFollow(personalityKey, legal, hand, plays, settings, mySeat, read, rng) {
  const winIdx = trickWinner(plays, settings);
  const winnerSeat = plays[winIdx].playerIdx;
  const winningCard = plays[winIdx].card;
  const winners = winningCards(legal, plays, settings, mySeat);
  const losers = legal.filter((card) => !winners.includes(card));
  const duck = () => shedCard(losers.length ? losers : legal, hand, settings).id;
  const position = plays.length; // 1 is second hand, 2 third, 3 last
  const playedSeats = plays.map((p) => p.playerIdx);

  if (read.ownNil) {
    // Shed the most dangerous card that still loses. Forced to win, win
    // cheap and keep the high cards for the team the Nil just left.
    if (losers.length) {
      return losers.slice().sort((a, b) => cardCost(b, settings) - cardCost(a, settings))[0].id;
    }
    return winners[0].id;
  }
  if (read.partnerNil) {
    if (winnerSeat === read.partnerSeat) {
      // Any card over the partner frees the partner, whoever plays next.
      return winners.length ? winners[0].id : duck();
    }
    if (!playedSeats.includes(read.partnerSeat)) {
      // The partner still has to play. Go high so the partner can slide
      // under, or trump in when void so a plain card can never stick.
      if (winners.length) {
        const plainWinners = winners.filter((c) => !isTrump(c, settings));
        return (plainWinners.length ? plainWinners[plainWinners.length - 1] : winners[0]).id;
      }
      return duck();
    }
    // The partner is already safe under somebody else. Play the hand.
  }
  if (read.oppNilSeats.includes(winnerSeat) && losers.length) return duck();
  if (read.avoidBooks && losers.length) return duck();

  if (winnerSeat === read.partnerSeat) {
    if (position === 3 || !winners.length) return duck();
    // Third hand over a low partner lead, with an opponent still behind:
    // a Queen or better in suit takes the trick the partner could not hold.
    // A high partner card, a trump lead, or a cut in front is left alone.
    const partnerLow = !isTrump(winningCard, settings) && winningCard.rank <= 10;
    const suitWinners = winners.filter((c) => !isTrump(c, settings));
    if (partnerLow && suitWinners.length && (read.needed > 0 || read.possibleShort)
      && suitWinners[suitWinners.length - 1].rank >= QUEEN) {
      return suitWinners[suitWinners.length - 1].id;
    }
    if (read.urgent && suitWinners.length) return suitWinners[suitWinners.length - 1].id;
    return duck();
  }

  if (!winners.length) return duck();
  const cheapest = winners[0];
  const burnsControl = isTrump(cheapest, settings)
    && trumpPower(cheapest, settings) >= HIGH_TRUMP_POWER;
  const lowTrick = !isTrump(winningCard, settings) && winningCard.rank <= 10;

  if (position === 3) {
    // Last seat sees the whole trick, so the cheapest winner is the play.
    // The one refusal: a joker, deuce, Ace, or King of trump for a low plain
    // trick early, when the books are not owed right now. That card is a
    // book later and a story now.
    if (burnsControl && lowTrick && !read.urgent && !read.possibleShort
      && read.remaining > 3 && losers.length) return duck();
    if (read.bagsAtRisk && burnsControl && losers.length) return duck();
    return cheapest.id;
  }
  if (position === 1) {
    // Second hand low. The partner plays last and can judge the full trick.
    // Exceptions: books owed right now, or a cheap cut of a plain Ace the
    // partner could only match by spending trump anyway.
    if (read.urgent || read.possibleShort) {
      const suitWinners = winners.filter((c) => !isTrump(c, settings));
      return (suitWinners.length ? suitWinners[suitWinners.length - 1] : cheapest).id;
    }
    if (isTrump(cheapest, settings) && !burnsControl
      && !isTrump(winningCard, settings) && winningCard.rank === ACE
      && (personalityKey === 'quiet' || personalityKey === 'bold')) {
      return cheapest.id; // Quiet Storm cuts hard, Bold Talker cannot resist
    }
    return losers.length ? duck() : cheapest.id;
  }
  // Third hand: the partner led and is losing, one opponent still behind.
  // In suit, go high enough that the last seat has to hold the top to beat
  // it. Void, cut with a real trump when one is held, but keep a control
  // card off a low trick unless the books are owed now.
  const suitWinners = winners.filter((c) => !isTrump(c, settings));
  if (suitWinners.length) return suitWinners[suitWinners.length - 1].id;
  if (burnsControl && lowTrick && !read.urgent && read.remaining > 3 && losers.length) {
    return duck();
  }
  const realCut = winners.find((c) => trumpPower(c, settings) >= 10
    && trumpPower(c, settings) < HIGH_TRUMP_POWER);
  if (personalityKey === 'wildcard' && rng() < 0.2 && winners.length > 1) {
    return winners[winners.length - 1].id;
  }
  return (realCut || cheapest).id;
}

/*
 * Purpose: pick a card id to play from the legal list.
 * context is optional public table state (see readTable). Without it the
 * bot still plays position and trump discipline from the trick alone.
 */
function chooseCard(personalityKey, hand, plays, settings, spadesBroken, mySeat,
  rng = Math.random, context = null) {
  const legal = legalCards(hand, plays, settings, spadesBroken);
  if (legal.length === 1) return legal[0].id;
  const read = readTable(hand, plays, settings, mySeat, context);
  return plays.length
    ? chooseFollow(personalityKey, legal, hand, plays, settings, mySeat, read, rng)
    : chooseLead(personalityKey, legal, hand, settings, mySeat, read, rng);
}

/*
 * Purpose: Blind Bids call, made from the bot's own dealt hand (the server
 * holds the cards; the bot has not "seen" them in story terms, this is just
 * its fixed rule). A bot declares Blind 6, the floor, only on a strong hand:
 * 4.2 or more expected books of its own, which with an average partner
 * clears a team 6 (Bold Talker swings at 3.9). Anything less and
 * the bot looks at its cards and bids normally. Returns 6 or null.
 */
function chooseBlind(personalityKey, hand, settings) {
  const est = estimateTricks(hand, settings);
  const bar = personalityKey === 'bold' ? 3.9 : 4.2;
  return est >= bar ? 6 : null;
}

/* Purpose: kitty exchange. Shed the cards the hand keeps least, which now
 * means low plain cards and short suits before any trump or honor. */
function chooseKittyDiscards(personalityKey, hand, settings, count) {
  const pool = hand.slice();
  const discards = [];
  while (discards.length < count && pool.length) {
    const card = shedCard(pool, hand, settings);
    discards.push(card.id);
    pool.splice(pool.indexOf(card), 1);
  }
  return discards;
}

/*
 * Purpose: Dealer's Kitty trade. The bot dealer looks at the kitty cards and
 * trades out a hand card only when a kitty card is stronger than the weakest
 * card it would give up. Weakest cards are considered cheapest first (plain
 * low cards before any trump, since trump costs 100 plus), strongest kitty
 * cards are claimed first. Returns 0, 1, or 2 hand card ids to trade away.
 */
function chooseDealerKittySwap(personalityKey, hand, kitty, settings) {
  const trade = [];
  const pool = hand.slice().sort((a, b) => cardCost(a, settings) - cardCost(b, settings));
  const offers = (kitty || []).slice().sort((a, b) => cardCost(b, settings) - cardCost(a, settings));
  for (const kc of offers) {
    if (!pool.length) break;
    if (cardCost(kc, settings) > cardCost(pool[0], settings)) { trade.push(pool[0].id); pool.shift(); }
  }
  return trade;
}

module.exports = {
  PERSONALITIES, PERSONALITY_ORDER, BOT_NAMES, estimateTricks, chooseBid,
  chooseBlind, chooseCard, chooseKittyDiscards, chooseDealerKittySwap,
};
