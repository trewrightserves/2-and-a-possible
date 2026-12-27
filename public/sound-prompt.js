/*
 * sound-prompt.js: the first-arrival sound question for 2 and a Possible.
 *
 * What this is: one shared script, loaded right after music-player.js on
 * both entry pages (Classic at /classic, the table at /table/), that asks
 * a brand new player, in one big popup over the lobby, whether they want
 * the music and the table sounds on. Tre asked for the question to be
 * impossible to miss, and for a Yes to start the music by itself.
 *
 * How it runs: if no choice is stored, the popup waits until the page is
 * on a lobby or home screen (a page may set window.TapSoundGate to a
 * function that returns true while a hand is in progress; the popup then
 * polls and stays out of the way until the hand ends), then shows. The
 * Yes tap is itself the user gesture browsers require, so the music
 * starts from that tap with no second interaction. The No tap stores the
 * choice and leaves everything quiet; the music bar stays on screen, so
 * the player can change their mind at any time.
 *
 * The choice persists in localStorage under one key both views read
 * (tap_sound_choice, 'on' or 'off'), so a returning player is never
 * asked twice and both views honor the same answer. The answer is also
 * broadcast as a 'tap-sound-choice' window event, which is how the table
 * view wires its own sound effects (public/table/js/sound.js) to the
 * same choice; the music itself is driven through MusicPlayer.applyChoice.
 *
 * Invariants: the popup has exactly two exits, Yes and No (a No is the
 * dismiss; there is no third ambiguous close), it never covers a hand in
 * progress, and a stored choice always wins over showing the popup.
 *
 * No test file of its own; the wiring is pinned by checks in
 * test/table-integration-test.js and test/classic-layout-test.js, and
 * the behavior is proven by the headless run in the sound popup report.
 */
(function () {
  'use strict';

  // ---------- constants ----------
  var STORE_CHOICE_KEY = 'tap_sound_choice'; // one key, both views
  var GATE_POLL_MS = 1500;                   // recheck while a hand runs
  var EVENT_NAME = 'tap-sound-choice';       // window event for the views

  // ---------- stored choice ----------
  // Purpose: read the saved answer without ever throwing, because
  // localStorage can be unavailable (private mode, blocked cookies).
  // Returns 'on', 'off', or null when the player has never answered.
  function readChoice() {
    try {
      var v = window.localStorage.getItem(STORE_CHOICE_KEY);
      return v === 'on' || v === 'off' ? v : null;
    } catch (e) { return null; }
  }
  function storeChoice(value) {
    try { window.localStorage.setItem(STORE_CHOICE_KEY, value); } catch (e) { /* answer just will not persist */ }
  }

  // Purpose: hand the answer to everyone who cares. The music player
  // takes it directly; the views hear the event and wire their own
  // effects. Called on the player's tap, never automatically, so the
  // Yes path always runs inside a real user gesture.
  function applyChoice(on) {
    storeChoice(on ? 'on' : 'off');
    if (window.MusicPlayer && typeof window.MusicPlayer.applyChoice === 'function') {
      window.MusicPlayer.applyChoice(on);
    }
    try {
      window.dispatchEvent(new window.CustomEvent(EVENT_NAME, { detail: { on: on } }));
    } catch (e) { /* an event nobody hears changes nothing */ }
  }

  // ---------- the popup ----------
  // Purpose: build the modal and its styles in this one file, the same
  // way music-player.js builds its bar, so each page only adds a script
  // tag. Felt green and gold, to match the table and the music bar.
  function buildPopup() {
    var style = document.createElement('style');
    style.textContent =
      '#sound-prompt{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(4,20,14,.62);padding:18px;box-sizing:border-box}' +
      '#sound-prompt .sp-card{background:rgba(8,43,32,.98);border:2px solid #f5b921;border-radius:18px;' +
      'box-shadow:0 14px 44px rgba(0,0,0,.6);max-width:420px;width:100%;padding:26px 22px 22px;text-align:center;color:#f7f3e8}' +
      '#sound-prompt h2{margin:0 0 8px;font-size:26px;line-height:1.2;color:#ffd968}' +
      '#sound-prompt p{margin:0 0 20px;font-size:15px;line-height:1.45;color:#cfe3d6}' +
      '#sound-prompt .sp-actions{display:flex;flex-direction:column;gap:12px}' +
      '#sound-prompt button{width:100%;min-height:58px;border-radius:999px;border:2px solid #f5b921;' +
      'font-size:18px;font-weight:700;cursor:pointer;padding:12px 16px;box-sizing:border-box}' +
      '#sound-prompt #sp-yes{background:#f5b921;color:#123324}' +
      '#sound-prompt #sp-no{background:transparent;color:#f7f3e8}';
    document.head.appendChild(style);

    var wrap = document.createElement('div');
    wrap.id = 'sound-prompt';
    wrap.innerHTML =
      '<div class="sp-card" role="dialog" aria-modal="true" aria-labelledby="sp-title">' +
      '<h2 id="sp-title">Want the music and sounds on?</h2>' +
      '<p>Autos Poiema on the speakers, cards snapping on the table.</p>' +
      '<div class="sp-actions">' +
      '<button id="sp-yes" type="button">Yes, turn it up</button>' +
      '<button id="sp-no" type="button">No, keep it quiet</button>' +
      '</div></div>';
    document.body.appendChild(wrap);

    var yes = wrap.querySelector('#sp-yes');
    var no = wrap.querySelector('#sp-no');
    // The answer is written on pointerdown or keydown, one step before
    // the click: the music player's first-gesture listener sits on the
    // window and reads the stored choice as the tap lands, so the tap
    // on No must have its answer saved before that listener runs, and
    // the tap on Yes must read as a Yes. The full apply still runs on
    // click, which is the gesture the browser credits for audio.
    function mark(on) { storeChoice(on ? 'on' : 'off'); }
    yes.addEventListener('pointerdown', function () { mark(true); });
    yes.addEventListener('keydown', function () { mark(true); });
    no.addEventListener('pointerdown', function () { mark(false); });
    no.addEventListener('keydown', function () { mark(false); });
    yes.addEventListener('click', function () { applyChoice(true); wrap.remove(); });
    no.addEventListener('click', function () { applyChoice(false); wrap.remove(); });
    if (yes.focus) yes.focus();
  }

  // Purpose: show the popup unless the player already answered, and
  // hold off while the page reports a hand in progress. A room link can
  // land a player beside a hand already running; the question belongs
  // on the lobby they pass through, never across live cards.
  function maybeShow() {
    if (readChoice() !== null) return;
    var busy = false;
    try { busy = typeof window.TapSoundGate === 'function' && !!window.TapSoundGate(); }
    catch (e) { busy = false; }
    if (busy) { window.setTimeout(maybeShow, GATE_POLL_MS); return; }
    if (readChoice() !== null) return; // answered while waiting
    buildPopup();
  }

  // ---------- boot ----------
  // The script loads at the end of the page body, after the music
  // player, so both the DOM and MusicPlayer are ready.
  function boot() { maybeShow(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.SoundPrompt = { choice: readChoice, applyChoice: applyChoice };
})();
