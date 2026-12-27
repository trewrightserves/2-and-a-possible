'use strict';
/*
 * classic-layout-test.js: the Classic boost geometry and wiring.
 *
 * What it proves: the boosted Classic page deals the Table view's
 * painted deck (it imports the shared painter and the shared back
 * asset), and the pure hand geometry extracted from the served page
 * keeps every row inside the panel at phone widths: two balanced
 * rows for a full hand, one row once the hand is small, and an
 * overlap step that never hides a corner index.
 * Run: node test/classic-layout-test.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3229;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra !== undefined ? ' - got: ' + JSON.stringify(extra) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const statsFile = path.join(os.tmpdir(), `tap-classic-layout-stats-${process.pid}.json`);
  const server = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), STATS_FILE: statsFile, ACTIVITY_STATS_FILE: statsFile + '.act' },
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await (await fetch(BASE + '/health')).json()).ok === true; } catch { await sleep(200); }
    }
    check('scratch server is up', up);

    const html = await (await fetch(BASE + '/classic')).text();

    console.log('\nWIRING - one shared deck');
    check('classic page imports the table painter module', html.includes("import('/table/js/cards.js')"));
    check('cardHTML deals painter images when the deck is loaded', /deckFaceUrl\(card\)/.test(html));
    check('classic backs use the shared table back asset', html.includes("/table/assets/card-back-v5.webp"));
    check('opponent fans are rendered from the shared back asset', html.includes('fan-back') && html.includes('oppFanHTML'));
    check('the duplicate text roster is gone', !html.includes('id="players-line"'));
    console.log('\nWIRING - the shared sound prompt');
    check('classic loads the sound prompt after the music player',
      html.includes('/music-player.js') && html.includes('/sound-prompt.js') &&
      html.indexOf('/music-player.js') < html.indexOf('/sound-prompt.js'));
    check('classic holds the sound prompt off during a live hand', html.includes('TapSoundGate'));
    const prompt = await fetch(BASE + '/sound-prompt.js');
    check('the sound prompt script serves', prompt.status === 200);

    const painter = await fetch(BASE + '/table/js/cards.js');
    check('the painter module itself serves', painter.status === 200);
    const back = await fetch(BASE + '/table/assets/card-back-v5.webp');
    check('the shared back asset serves', back.status === 200 && (back.headers.get('content-type') || '').includes('webp'));

    console.log('\nGEOMETRY - cards share one 5:7 silhouette');
    check('hand cards size height from width at 1.4 (5:7)', html.includes('--ch: calc(var(--cw) * 1.4)'));
    check('played cards size height from width at 1.4 (5:7)', html.includes('--ph: calc(var(--pw) * 1.4)'));

    console.log('\nHELPERS - hand rows and overlap step, extracted from the page');
    const m = html.match(/\/\/ ---- classic layout pure helpers \(testable\) ----([\s\S]*?)\/\/ ---- end classic layout pure helpers ----/);
    check('layout helper block is present in the served page', !!m);
    const { handRows, handStep } = new Function(`${m[1]}; return { handRows, handStep };`)();
    check('13 cards read as two rows of 7 over 6', JSON.stringify(handRows(13)) === '[7,6]', handRows(13));
    check('16 kitty cards read as two rows of 8', JSON.stringify(handRows(16)) === '[8,8]', handRows(16));
    check('10 cards split evenly 5 over 5', JSON.stringify(handRows(10)) === '[5,5]', handRows(10));
    check('8 cards split 4 over 4', JSON.stringify(handRows(8)) === '[4,4]', handRows(8));
    check('7 cards stay on one row', JSON.stringify(handRows(7)) === '[7]', handRows(7));
    check('a final single card is one row of one', JSON.stringify(handRows(1)) === '[1]', handRows(1));
    check('an empty hand has no rows', JSON.stringify(handRows(0)) === '[]', handRows(0));
    // Row width at the three release-gate widths: card width follows
    // the page rule (18vw clamped 54..76) and the panel inner width
    // is the wrap width minus wrap and panel padding (56 total).
    for (const vw of [360, 390, 780]) {
      const cw = Math.max(54, Math.min(76, vw * 0.18));
      const avail = Math.min(vw, 560) - 56;
      for (const n of [13, 10, 7, 4, 2, 1]) {
        const rows = handRows(n);
        const fits = rows.every(count => cw + (count - 1) * handStep(count, cw, avail) <= avail + 0.6);
        check(`at ${vw}px wide a ${n}-card hand fits its panel`, fits);
      }
      const step7 = handStep(7, cw, avail);
      check(`at ${vw}px wide the 7-card step keeps indices exposed (>= 26px and <= 62% of a card)`, step7 >= 26 && step7 <= cw * 0.62 + 0.01, step7);
    }
    check('a lone card needs no step shrink', handStep(1, 72, 334) === 72);
  } finally {
    server.kill();
    try { fs.unlinkSync(statsFile); } catch {}
  }
  console.log(`\nclassic-layout: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
