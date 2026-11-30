# 2 and a Possible - Online Spades

The second game in the We All Gone Eat game suite. Spades the way the table
talks it: four players, partners across the table, played on any phone
browser with a 4-letter room code. No installs, no accounts, no app store.
Short a player or three? Bots fill the empty seats, so one person can run a
full table solo.

The name is the bid every Spades player knows: "I got 2, and a possible."
Here it is a real bid you can call. See the signature bid below.

## Run it locally

```bash
cd app
npm install   # one dependency: ws (already vendored in this folder)
npm start     # serves on http://localhost:3001
```

Open `http://localhost:3001` in a browser. One player creates a room and
shares the 4-letter code; everyone else joins with the code. Starting the
game fills any empty seats with bots.

Optional environment variables:

| Variable           | Default        | Purpose                                  |
|--------------------|----------------|------------------------------------------|
| `PORT`             | `3001`         | Port the server listens on.              |
| `BOT_DELAY_MIN_MS` | `900`          | Fastest a bot acts (bid, kitty, play).   |
| `BOT_DELAY_MAX_MS` | `2200`         | Slowest a bot acts, the human pause.     |
| `TRICK_PAUSE_MS`   | `1100`         | Pause to read a finished trick.          |
| `STATS_FILE`       | `./stats.json` | Where player records are stored.         |

## How a hand flows

1. **Lobby** - host creates the room, everyone joins by code, host sets the
   House Rules below and starts. Bots fill any seats still empty.
2. **Deal** - 13 cards each. With the Kitty set to High Bidder, 12 cards
   each plus a 4 card kitty. With the Kitty set to Dealer's, 13 cards
   each from the full 54 card deck and the 2 leftover cards are the
   kitty. Dealer rotates every hand.
3. **Bidding** - each player bids once, starting left of the dealer: a
   number from 1 up to the cards in hand, Nil, or the signature bid. The
   team bid is the two partners' bids added together. Exception: with the
   First Hand Bids Itself rule on, hand 1 has no bidding round at all.
   With Blind Bids on, a blind window comes before bidding on any hand
   where a team trails by 100 or more: see House Rule 4.
4. **Kitty exchange** (Kitty modes only) - in High Bidder mode, the
   highest individual bidder picks up the kitty after bidding, then puts
   4 cards back; ties go to the earliest bidder. In Dealer's mode, the
   dealer works the kitty before bidding: he alone sees the 2 kitty
   cards and may trade 0, 1, or 2 cards from his hand for them.
   Exception: with First Hand Bids Itself also on, hand 1 has no high
   bidder, so the dealer does the exchange on that hand in either mode.
5. **Play** - the player left of the dealer leads the first trick. Follow
   suit if you can. Spades are trump and cannot be led until broken, unless
   a hand is all spades. Trick winner leads the next trick.
6. **Score** - the hand breakdown shows every team's math: bid, books, base
   points, sandbags, Nil and Possible results. Host deals the next hand.
7. **Win** - depends on the Game Format the host picked (see below). In a
   points game, the first team to the target score wins; if both teams
   cross the target on the same hand, the higher score wins and a dead
   tie plays another hand. In Best of 7, the first team to win 4 rounds
   wins. In every format, a team that takes 10 or more books on hand 1
   wins the whole game on the spot.

Dropped connections are safe: rejoin with the same name and the room code
(the phone remembers your seat token) and your seat, hand, and score are
restored.

## Scoring (exact, as implemented)

- **Make the team bid:** 10 points per bid book, plus 1 point per
  overtrick. Overtricks are **sandbags**.
- **Sandbags:** every 10 cumulative sandbags cost the team **100 points**,
  charged on the hand where the tenth bag lands.
- **Miss the team bid (set):** minus 10 points per bid book. No sandbags
  are earned on a set hand.
- **Nil:** plus 100 if the Nil bidder takes no tricks, minus 100 if they
  take even one. A Nil bidder's tricks still count toward the team total
  for the partner's bid. Both partners may bid Nil; each is judged on its
  own.
- **Target:** set by the Game Format below.

## Game Format (host picks in the lobby)

The Quick Game toggle is gone. The host now picks the finish line from a
format picker in the lobby:

- **Points: 250, 350, 500, or 750** (500 is the default). First team to
  reach the target wins; if both teams cross it on the same hand, the
  higher score wins, and a dead tie plays another hand.
- **Best of 7:** no points target ends the game. Each completed hand is
  a round. **Round winner, exact definition:** a team that was set on
  the hand cannot win the round. Among the teams that were not set, the
  team with the higher hand score wins the round. If the eligible teams
  tie on hand score, or both teams were set, the round goes to neither
  team. The first team to win 4 rounds wins the game. Scores still add
  up hand to hand for the scoreboard, but only rounds end a Best of 7
  game. The client shows rounds won for both teams (first to 4).

## Boston

A team that takes **every book in a hand** (13 of 13, or 12 of 12 with
the High Bidder Kitty; a Dealer's Kitty hand has 13 books) runs a Boston. The server flags it on the hand result
(`bostonTeam`) and the client celebrates it with a full table overlay.
A Boston changes no scoring by itself; the hand scores exactly as bid
and played. (On hand 1, a Boston also triggers the 10 on the first hand
win below.)

## 10 on the first hand

If a team takes **10 or more books on the first hand of the game**, that
team immediately wins the whole game, in every format, whatever the
score or the rounds say. The server ends the game at hand 1 scoring
with the game over reason `tenOnFirst`, and the client shows the
special 10 ON THE FIRST HAND celebration over the final standings. With
the High Bidder Kitty on, a hand has 12 books and 10 or more still
triggers it; a Dealer's Kitty hand has 13 books. The
rule applies on First Hand Bids Itself hands too (that hand has books,
just no bids).

## The signature bid: 2 and a Possible

Any player, on their bid turn, may bid **2 and a Possible** instead of a
number. Exact scoring, as implemented:

- It counts as **2** toward the team bid.
- The bidder personally takes **3 or more** books: the team earns a
  **20 point bonus**.
- The bidder takes **exactly 2**: the bid is made. No bonus, no penalty.
- The bidder takes **0 or 1**: the guarantee missed, **minus 20 points**.
  That alone does not set the team; the set is still decided by team books
  against the team bid, as usual.
- It works with every House Rule below, including JJDD and the Kitty (in a
  Kitty hand it still counts as 2, judged on the bidder's own books).

## House Rules (host toggles in the lobby, all OFF by default)

1. **Joker Joker Deuce Deuce** - the trump order at the top becomes:
   Big Joker, Little Joker, 2 of Spades, 2 of Diamonds, then Ace of
   Spades on down. Both jokers are added and the 2 of Hearts and the 2 of
   Clubs are removed, so the deck stays at 52 cards. Both deuces count as
   spades for following suit: the 2 of Diamonds must follow a spade lead,
   and it does not count as a diamond when diamonds are led. Stacked with
   the Dealer's Kitty below, the deck is the full 54 instead: the red
   deuces stay in as regular hearts and clubs (see the Kitty rule).
2. **The Kitty (a three way setting: Off, High Bidder, or Dealer's)** -
   the Kitty is one setting with two play styles, and either style
   stacks with every other House Rule.
   - **High Bidder** - each player is dealt 12 cards and 4 cards go face
     down as the kitty. After bidding, the highest individual bidder
     picks up the kitty (ties go to the earliest bidder), looks at all
     16 cards, and puts any 4 back face down. The discards are out of
     the hand and score nothing. The hand plays 12 tricks. (This is the
     original kitty; a legacy boolean `true` for the setting reads as
     High Bidder.)
   - **Dealer's** - the deck is the full 54 cards: the standard 52 plus
     the Big Joker and the Little Joker, and the jokers are the two
     highest spades. Each player is dealt 13 cards and the 2 leftover
     cards are the kitty, face down. Before bidding, the dealer alone
     may look at the 2 kitty cards and swap 0, 1, or 2 cards from his
     hand for kitty cards; the cards he gives up become the buried
     kitty and are out of the hand. Then bidding proceeds normally and
     the hand plays 13 tricks. Without JJDD, all deuces are plain cards
     in their own suits. With JJDD stacked, the 2 of Spades and the 2 of
     Diamonds also count as spades under the usual JJDD ranking, and the
     2 of Hearts and 2 of Clubs STAY IN the deck as regular hearts and
     clubs: the red deuce removal only applies when JJDD is on and the
     Kitty is not set to Dealer's.
3. **First Hand Bids Itself** - hand 1 has no bidding round at all: no
   number bids, no Nil, and no signature bid. The hand plays out and each
   team's bid for that hand is set after the fact to the number of books
   the team actually took. Exact scoring for hand 1: 10 points per book
   taken, and that is all. Nobody can be set, no overtricks exist (the bid
   equals the books), no sandbags are earned on hand 1 so the team's
   cumulative sandbag count does not move and no sandbag penalty can land
   on that hand, and there are no Nil or Possible adjustments. From hand 2
   onward bidding is completely normal. If a Kitty mode is also on, hand 1
   has no highest bidder, so the dealer works the kitty on that hand (the
   4 card put back in High Bidder mode, the up to 2 card trade in
   Dealer's mode); hands 2 and later use the mode as usual. The
   target score is unchanged.
4. **Blind Bids** - **a blind bid is a team bid.** At the start of a hand,
   if a team trails the other team by 100 points or more (score difference
   of 100 or more, using the current game scores), the hand opens with a
   blind window: the trailing team's cards are dealt face down and are
   not sent to those players yet. Each player on the trailing team either
   calls a blind bid or looks at their cards. Looking ends that player's
   blind chance for the hand; a player who has looked cannot call blind.
   A blind bid is 6, 7, 8, 9, or 10, and that number is the team's whole
   bid for the hand, the combined books the team must take. The declaring
   player's partner places no bid of their own (their bid is recorded as
   covered by the blind), and only one blind bid can stand per team per
   hand: the first declaration locks it. The other team bids normally,
   unless it is also trailing by 100 or more, which cannot happen for
   both teams at once. Exact scoring: if the team makes its blind team
   bid, the blind books pay double, 20 points per book of the blind bid,
   plus 1 point per overtrick, with sandbag accounting exactly as usual
   (a made Blind 7 on the number scores 140; a made Blind 7 with 2
   overtricks scores 142 and earns 2 sandbags). If the team misses, the
   set penalty is the normal rate, minus 10 points per book of the team
   bid; the set penalty is not doubled. There is no Blind Nil in this
   implementation. Blind bids cannot be called on a First Hand Bids
   Itself hand, because that hand has no bidding at all. With the High
   Bidder Kitty on, the blind declarer is their team's bidder of record:
   the blind value counts in the high bid comparison, and if the
   declarer is the highest bidder at the table they do the kitty
   exchange, seeing the kitty when they pick it up. With the Dealer's
   Kitty on, the dealer trade normally runs before bidding, but it
   cannot run before a blind call (the dealer must not see cards yet),
   so it waits for the blind window to close. **If the dealer's own
   team declares a blind bid, the trade is skipped that hand: the kitty
   stays buried and unseen.** If only the opposing team declares blind,
   the trade proceeds normally once the window closes.
5. **Renege Call Outs** - with this rule on, the table plays like a real
   one: a player MAY play off suit while still holding the led suit. The
   server allows it and secretly records, for every completed book, each
   player's card and whether that player still held the led suit at that
   moment. Any player may call out an opponent during the hand (after at
   least one book is complete) or at the hand summary, but the accuser
   must name the accused player AND the exact book it happened on, and
   each team gets ONE call per hand. The server rules immediately and
   announces the verdict to the whole table. **Penalty: 3 books.** If
   the call is proven, the reneging team loses 3 books from its count
   for the hand; if the call is false, the accusing team loses 3 books
   instead (a team's count never drops below zero). **Order of
   operations:** book adjustments are applied BEFORE bids are judged,
   and before the Boston and 10 on the first hand checks, so a proven
   renege can set a team, kill a Boston, or take away a first hand 10.
   A call made at the hand summary re-scores the hand on the spot
   (totals, board scores, and any game over check all use the adjusted
   numbers); call outs close once the next hand is dealt. The only
   proof shown is that book's cards, which were already public, plus
   the one led suit card the accused was holding at that moment; no
   unplayed card is ever revealed. Bots never renege: they always
   follow suit when they can, even with this rule on. With the rule
   off, follow suit is hard enforced exactly as before and no call out
   button appears.

## Player records (My Record)

Every human player carries a **career record** that follows them across
rooms and days. There are no accounts and no sign up: the first time
the page loads, the browser generates a random player ID and keeps it
in localStorage (`tap-player-id`). The client sends that ID when it
creates or joins a room, the server attaches it to the seat, and the
record is keyed by it. The name on the record is the player's current
name; the latest name seen for the ID wins. Clear the browser's site
data and the device starts over with a fresh ID and an empty record.

What is tracked, per human player (bots never get records, and neither
do seats whose client sent no player ID, so older clients play exactly
as before):

- **Books won**: every book (trick) the player personally takes, summed
  across all hands and games. This is the headline stat.
- **Hands played** and **games played / games won**: a game counts at
  game over for every seated human, and a win counts when their team
  won, whatever the game over reason (target, Best of 7 rounds, or 10
  on the first hand).
- **Bostons** and **10 on the first hand**: one for each player on the
  team that ran the Boston or took 10 or more on hand 1, using the
  hand's official flags (renege book adjustments included, exactly as
  the game itself judges them).
- **Nil bids**: bid count, and made count (the bidder took no books).
  Nil only; there is no Blind Nil in this game.
- **Blind bids**: called and made, credited to the **declaring player
  only**, because a blind bid is a team bid. Made means the team made
  the blind number on the final scored hand.
- **Call outs**: proven, for each call out the player made that
  resolved proven; caught, for each proven call out that named them.

**Counting happens exactly once per hand.** Hand scoring is
provisional: a Renege call out made at the hand summary re-scores the
hand on the spot, and the scoring routine can run more than once for
one hand. Career hand stats therefore settle only when the hand is
FINAL, when the next hand is dealt or when the hand ended the game,
and they are read from the hand's final record (the final trick
counts, bids, blind declaration, and adjudications). A re-scored hand
counts its books, its call out, and everything else exactly once.

**Where the record shows up.** The player's own full record rides on
their personal state (`you.stats`) and is shown in the **My Record**
panel, openable from the home screen, the lobby, and the table: games,
wins and win rate, hands, total books won, Bostons, 10 on the first
hand, Nils made of bid, Blinds made of called, call outs proven, and
times caught. A player with nothing yet sees "No games on your record
yet. Your first table awaits." At the table, each seat's public line
carries a compact career summary (career games won and total books,
for example "12 W · 340 books") so players can size each other up.

**Storage.** Records live in a JSON file on disk next to the app
(`stats.json`, gitignored; the path is overridable with the
`STATS_FILE` environment variable, which is how the test suite keeps
its counts isolated). The server loads it at boot, saves it shortly
after any change, and starts empty rather than crashing if the file
is missing or corrupt. **Known limitation, accepted for the testers
phase:** on the free hosting tier the app's local disk can reset on
redeploys, which would reset the records with it. A hosted database
is the fix when the game outgrows the testers phase. There is no
leaderboard yet; that is a later phase built on these records.

## Chat and reactions (no table talk)

The chat drawer (pill at the bottom right, with an unread badge) is
open in the lobby, between hands, and after the game. During the blind
window, bidding, the kitty exchange, and play, free text chat is
CLOSED, and the server itself rejects it with "Chat is closed during
play. No table talk." That is the anti strategy rule: nothing typed at
the table can carry a signal to a partner. During play, players send
preset reactions instead: 😂 😎 👏 🔥 😮 🎉 😅 🤝. A reaction floats
big over the sender's seat for everyone and leaves a small entry in
the chat log. The set is curated on purpose: no suits, no numbers, no
card or bid references, and the server rejects anything not on the
list. Chat history is kept per room and shown to anyone who joins.
Bots never chat and never react.

**Table format:** play is **Partners** only (seats 1 and 3 vs seats 2
and 4). A Cutthroat (every player for themselves) format is not in the
game and there is no toggle for it; it is a candidate for a later
version. (The Game Format picker above is about the finish line, not
the table format.)

## Multi-table play (My Tables)

One player can hold seats in up to 5 rooms at once. The client runs a
table manager: one WebSocket per room, each table keeping its own
room state, chat log, and UI state. The My Tables bar across the top
of the screen lists every joined table with its room code and a short
status (Lobby, Bidding, Your bid, Kitty, Hand 3, the hand score at
hand end), and tapping a chip switches the main view to that table.
Switching is instant and lossless: no rejoin, no state reset, the
game left behind keeps playing, and its state is current on return.

When a background table reaches this player's bid turn, kitty turn,
blind call, or play turn, its chip shows a pulsing YOUR TURN badge.
The view never auto switches, and background moments never interrupt
the active table: a Boston or a finished game on a background table
updates only its chip, and a finished table shows Won or Lost until
it is dismissed. The X on a chip leaves that table and frees its
slot. Creating or joining a 6th table is refused in the client with
"You are at 5 tables. Leave one to join another."

Seats persist across a page reload: localStorage keeps a list of
{code, token, name} entries under `tap-tables` (the old single
tap-code/tap-token pair migrates into the list on first load), and on
load the client rejoins every saved table with its token. A table
whose rejoin fails (the room expired, started without you, or
filled) is dropped from the list silently. Per table features (chat
with the no table talk rule, reactions, renege call outs, kitty
trades, blind bids, host controls) work on the active table exactly
as in a single table session, and a player can be the host in one
room and a guest in another. The server needed no changes for any of
this: rooms, seats, and per seat tokens were already independent.

## Room expiration

Rooms expire when nobody is using them, to free server memory. The
server tracks each room's last human activity: room create, join, any
human message, and the last human disconnecting. Bot moves do not
count (bots finish a hand after everyone leaves, and that is not
somebody using the room). A room with at least one human currently
connected NEVER expires: a parked background table on an open socket
is in use, not idle, which is what makes multi-table play safe. With
zero humans connected, a room in the lobby expires after 1 hour idle,
and a game in progress or finished expires after 2 hours. A sweep
runs every 5 minutes and deletes expired rooms. A join or rejoin
against an expired code gets the same "Room not found. Check the
code." error as a bad code, and the multi-table client drops such
tables from its saved list silently. The windows and the sweep
interval are env overridable (`ROOM_IDLE_LOBBY_MS`,
`ROOM_IDLE_GAME_MS`, `ROOM_SWEEP_MS`) so tests can run them short.

## Animations

All animation is CSS and JS inside the single client file. No CDN; the
only image assets anywhere are the local cast portraits below.

- **Cutting with spades** - the server flags every completed trick that
  was cut (the winner took it with a trump over a non trump lead). The
  winning card pulses big with a red and gold flash, the trick panel
  calls out CUT with the cutter's name, and the last book line notes
  the cut. The first time spades are broken in a hand, a SPADES BROKEN
  callout fires.
- **Trick flow** - played cards slide into the table, and during the
  pause after a trick the finished book stays on the table with the
  winner's slot lit gold while the winning card collects with a pulse.
- **Boston** - a full table celebration overlay: big BOSTON text,
  falling confetti, and the team that took every book, named. It shows
  for about 3 seconds and can be tapped away.
- **10 on the first hand** - a bigger, blue lit celebration overlay:
  10 ON THE FIRST HAND, naming the winning team, over the final
  standings.
- **Hand end** - the score breakdown panel animates in.
- **Reactions** - a preset reaction floats up big over the sender's
  seat and fades, about a second and a half.
- **Call out verdicts** - a proven or false renege call lands as a big
  table callout (RENEGE PROVEN or FALSE ACCUSATION) naming the teams
  and the 3 book penalty.

### Celebration preview hooks (for screenshots and graphics review)

Open the home page with a query string to preview a celebration state
without playing a game. Preview only: it draws over the home screen
and never touches server logic or a live game.

- `?demo=cut` - a sample trick where a spade cuts in, with the CUT callout
- `?demo=broken` - the SPADES BROKEN callout over a sample trick
- `?demo=boston` - the BOSTON celebration overlay
- `?demo=ten` - the 10 ON THE FIRST HAND celebration overlay
- `?demo=callout` - the Renege Call Out panel over sample books
- `?demo=chat` - the chat drawer open with sample table talk
- `?demo=aura` - the table in team colors with the run the table aura tiers, including a medallion fully on fire

## The look: cast and polish

The table wears a deep felt with a light pool at the center, a dark wood
rail around the play area, and a soft vignette, all CSS gradients. Card
faces are unchanged (white face, rank and suit in the corner, one large
suit symbol in the center). Face down cards wear a designed back: deep
red with a gold border, a lattice pattern, and a gold spade emblem, in
the family of the backs Cousin Peaches holds in her portrait. Empty
seats at the table show a card back; during the blind window the local
player's own unseen hand shows as 13 backs.

**Cast medallions.** Every seat gets a circular portrait in a gold ring.
The art lives in `public/characters/` (served by an exact name static
route in server.js): `char-host-final.webp`, `char-peaches-final.webp`,
`char-bertha-final.webp`, `char-junebug-final.webp`. Mapping:

- The local player is always the Host portrait.
- A bot named for a cast member (Auntie Bertha, Uncle June Bug, Cousin
  Peaches) wears that face wherever it sits.
- Any other bot takes the seat portrait: partner seat Cousin Peaches,
  left opponent Auntie Bertha, right opponent Uncle June Bug.
- Human players in non host seats get an initial letter medallion in
  the same gold ring style. Names display as they always have;
  portraits are visual identity only.

**Run the table auras.** A player's medallion charges up with the books
they take in the current hand, per the animation style guide: 3 to 4
books raise a soft translucent gold aura cloud; 5 or more books catch
fire: layered counter rotating flame rings around the rim, rising
ember specks, and a warm glow spilling onto the felt, all translucent
so the face stays readable. Winning a book pulses the winner's
medallion during the trick pause, and when a team is set its medallions
shake once as the hand result lands. The card that cuts a trick keeps
a gold glowing outline after its pulse. Playable cards lift when it is
your turn, and played cards arc into the table with a soft shadow.

**Seats and team colors.** The four seats sit around the table itself:
you at the bottom edge, your partner directly across at the top, the
opponents at the left and right edges, each seat's medallion, name
plate, and bid and books line anchored to its edge, with the trick in
the clear center and each card set down toward the seat that played
it. Teams are color coded relative to the viewer: your team is GOLD
(medallion rings, name plates, and the scoreboard panel labeled with
both partners' names joined by a plus), the opponents are TEAL in the
same three places. A faint gold glow runs down the vertical axis
between you and your partner, a fainter teal one across between the
opponents, and the partner's name plate carries a PARTNERS tag, so a
first time viewer can name both partnerships at a glance.

## Bots

The host can seat bots from the lobby, and starting a game auto fills any
remaining seats. Bots bid from their own hand strength, play legal cards
only, work the High Bidder kitty by shedding their lowest plain cards,
and never see another player's hand. A bot dealing under the Dealer's
Kitty trades a hand card only when a kitty card is stronger than the
weakest card it would give up, so it trades 0, 1, or 2 cards. Under First Hand Bids Itself, bots simply do not
bid on hand 1 (nobody does) and play the hand normally; a bot dealing
hand 1 with the Kitty on works the kitty like any dealer. Under Blind
Bids, a bot on an eligible trailing team follows one fixed rule: it
declares Blind 6, the floor, when its dealt hand rates at 5 or more
expected books (4.5 for Bold Talker), and otherwise looks at its cards
and bids normally. Personalities: **Steady Eddie** bids what the hand
shows, **Bold Talker** bids up, **Quiet Storm** plays low and keeps the
Ace late, **Wild Card** swings on bids and sometimes burns a bigger card
than the trick needs. Hosting never falls to a bot, and a room closes on
schedule once the last human leaves.

## Files

```
server.js          Game server: HTTP + WebSocket, rooms, phases, scoring calls
game.js            Pure logic: deck, trump ranking, tricks, legal plays, scoring
bots.js            Bot bidding, card play, and kitty choices
public/index.html  The entire phone client (no build step, no CDN)
public/characters/ The four cast portraits (webp) for the seat medallions
test/e2e-test.js   Unit checks plus scripted WebSocket games
test/last-run.log  Latest test output (318 checks)
stats.json         Runtime player records (gitignored, created by the server)
```

## Test

```bash
npm test   # unit checks, then scripted games against a spawned server
```

The suite covers: deck shape with and without JJDD, the full JJDD trump
ranking, trick winners, follow suit (including the 2 of Diamonds counting
as a spade), the spades lead rule, exact scoring (make, set, sandbags and
the 10 bag penalty, Nil made and busted, double Nil, and all three
Possible outcomes), bot judgment, a scripted 4 human hand with a Nil bid
and a Possible bid where the server score is recomputed independently and
matched, a JJDD plus Kitty quick game with bots played all the way to a
winner at 250, the kitty exchange (16 cards in hand, 12 tricks played),
and seat rejoin by token. First Hand Bids Itself coverage: the toggle in
settings, hand 1 skipping bidding and scoring exactly 10 points per book
with no set possible, hand 2 bidding normally, the rule off leaving hand
1 unchanged, and a First Hand plus Kitty bot game where the dealer works
the hand 1 kitty. Blind Bids coverage: the toggle in settings, no blind
window at level scores or under a 100 point gap, the window opening for
the trailing team with cards still unseen, the leading team barred, no
blind after looking, the 6 to 10 range enforced, the partner covered and
unable to add a bid, a scripted blind hand whose score is recomputed
independently from the team bid formula (double pay on a made blind, the
normal set rate on a miss, both checked in the scoring unit tests), and a
full bot game with Blind Bids on played to a winner. Game Format
coverage: the picker accepting 250, 350, 500, and 750 and refusing an
off menu target, a full Best of 7 bot game ending at exactly 4 rounds
won with the bestOf7 reason, the round winner definition unit tested
(a set team cannot win the round, a tie awards neither), the 10 on the
first hand rule ending a steered game at hand 1 with the tenOnFirst
reason (and scored at unit level in every format, Kitty included), the
Boston flag on an all books hand, and cut detection on a trick won by
trumping a non trump lead. Chat coverage: text delivered in the lobby
and between hands, rejected during bidding and play with the no table
talk notice, a preset reaction relayed during play, and a non preset
reaction refused. Renege Call Outs coverage: the toggle in settings,
an off suit play rejected with the rule off, the same play accepted
and secretly recorded with the rule on, the public book record carrying
no secret data, a partner accusation refused, a true accusation on the
right book proven with 3 books off the reneging team, a second call by
the same team refused, a false accusation costing the accusing team 3
books, hand totals recomputed independently with the adjustments, and
a call out at the hand summary re-scoring the hand. Dealer's Kitty
coverage: the mode mapping (legacy boolean true reads as High Bidder),
the 54 card deck composition with and without JJDD stacked (red deuces
in as plain hearts and clubs in the stacked deck, trump deuces still
spades), the bot dealer trade rules, scripted dealer trades of 0, 1,
and 2 cards with only the dealer able to see the kitty, a full JJDD
plus Dealer's bot game played to a winner at 250 with all 54 cards
circulating, and the Blind Bids interaction: a blind hand where the
dealer's own team declared (the trade is skipped, the dealer never
sees the kitty) and a blind hand where only the opposing team declared
(the trade runs and the traded card lands). Multi-table coverage:
the pure client helpers extracted from the served page and unit
tested (the 5 table cap, the your turn test for bid, kitty, play, and
blind turns, the saved list upsert and removal with its own 5 entry
cap, legacy single seat migration into the list, and the chip status
text), one player holding seats in two rooms at once over two
sockets with chat and a bid each proven to land in one room only,
both seats reclaimed by token after a disconnect (the reload restore
path), and a full game played to a winner on the background table
while the other room was driven by hand. Room expiration coverage,
against a second server spawned with shortened windows: a
disconnected lobby room expiring and answering like a bad code, a
disconnected in-progress game expiring on the longer game window, a
room with a connected human never expiring past the window, and
rejoins inside the window resetting the idle clock. Player records
coverage: a scripted hand whose books are matched against the hand
record exactly, a Nil bid counted made or busted by the books, a made
Blind 6 credited to the declarer (one called per declaration across a
whole steered game, with hands and books matched against an
independent count from the public state stream), full games in two
separate rooms accumulating on one player ID against the same
independent count, a second player ID at the same tables holding a
fully separate record, the stats file holding exactly the human IDs
(bots get none), a proven call out banking one proven for the accuser
and one caught for the reneging player, a false call out at the hand
summary re-scoring the hand without double counting its books or the
call, a seat with no player ID playing normally with no record, and
the store surviving a server restart (written, restarted, read back).
Latest verified result: **318 passed, 0 failed**, in two consecutive
runs.

## Deploy notes (not deployed)

Same shape as We All Gone Eat: a single Node process serving the client
and the WebSocket traffic on one `PORT`, rooms in memory. It fits Render,
Railway, or Fly style hosts at a single instance. Deployment is a separate
decision; v1 ships locally only.
