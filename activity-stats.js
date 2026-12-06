'use strict';
const fs = require('fs');
const path = require('path');

// Separate from player career records. All dates and retention use UTC.
module.exports = function activityStats(file) {
  const fields = ['rooms', 'humanJoins', 'botSeats', 'gamesStarted', 'gamesCompleted', 'peakHumans'];
  const empty = () => Object.fromEntries(fields.map(f => [f, 0]));
  const day = (offset = 0) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
  const daily = Object.create(null);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [date, values] of Object.entries(raw)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !values || typeof values !== 'object') continue;
      daily[date] = empty();
      for (const f of fields) if (Number.isSafeInteger(values[f]) && values[f] >= 0) daily[date][f] = values[f];
    }
  } catch (e) { if (e.code !== 'ENOENT') console.error('activity stats load failed', e.message); }
  const totals = { connections: 0, rooms: 0, humanJoins: 0, botSeats: 0, gamesStarted: 0, gamesCompleted: 0, connectedHumans: 0, peakHumans: 0 };
  let timer = null, dirty = true;
  function today() {
    for (const date of Object.keys(daily)) if (date < day(89) || date > day()) { delete daily[date]; dirty = true; }
    if (!daily[day()]) { daily[day()] = empty(); dirty = true; }
    if (daily[day()].peakHumans < totals.connectedHumans) { daily[day()].peakHumans = totals.connectedHumans; dirty = true; }
    return daily[day()];
  }
  function flush() {
    today();
    if (!dirty) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + '.tmp', JSON.stringify(daily, null, 2) + '\n');
      fs.renameSync(file + '.tmp', file);
      dirty = false;
    } catch (e) { console.error('activity stats save failed', e.message); }
  }
  // One periodic flush bounds writes even during sustained traffic; shutdown
  // is the exception so the last few seconds are not lost on a clean stop.
  timer = setInterval(flush, 10000);
  timer.unref();
  function count(field) { totals[field]++; today()[field]++; dirty = true; }
  function connect() {
    totals.connections++;
    totals.connectedHumans++;
    totals.peakHumans = Math.max(totals.peakHumans, totals.connectedHumans);
    today();
  }
  function disconnect() { today(); totals.connectedHumans--; }
  today();
  flush(); // Create missing storage at boot, before traffic.
  process.on('exit', flush);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { flush(); process.exit(0); });
  function html(openRooms) {
    const current = today();
    const labels = ['Rooms', 'Human joins', 'Bot seats', 'Games started', 'Games completed', 'Peak humans'];
    const cells = record => fields.map(f => `<td>${record[f]}</td>`).join('');
    const header = `<tr><th>Date (UTC)</th>${labels.map(x => `<th>${x}</th>`).join('')}</tr>`;
    const rows = Array.from({ length: 14 }, (_, i) => `<tr><th>${day(i)}</th>${cells(daily[day(i)] || empty())}</tr>`).join('');
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>2 and a Possible — activity</title><style>body{font:16px system-ui;margin:2rem;line-height:1.5}table{border-collapse:collapse}th,td{padding:.5rem;border:1px solid #aaa;text-align:right}.scroll{overflow:auto}</style><h1>Player activity</h1><h2>Right now</h2><p>Connected humans: ${totals.connectedHumans} · Open rooms: ${openRooms}</p><h2>Today</h2><div class="scroll"><table>${header}<tr><th>${day()}</th>${cells(current)}</tr></table></div><h2>Last 14 days</h2><div class="scroll"><table>${header}${rows}</table></div><h2>Since server boot</h2><p>Connections: ${totals.connections} · Rooms: ${totals.rooms} · Human joins: ${totals.humanJoins} · Bot seats: ${totals.botSeats} · Games started: ${totals.gamesStarted} · Games completed: ${totals.gamesCompleted} · Peak humans: ${totals.peakHumans}</p><p>Humans are connected WebSocket clients, not unique people. Joins include room creators and reconnects. Daily history uses UTC and retains 90 days; missing days show zero.</p></html>`;
  }
  return { count, connect, disconnect, html };
};
