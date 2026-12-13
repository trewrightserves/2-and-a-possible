/*
 * sound.js: the table sounds, synthesized locally with WebAudio.
 *
 * Parts: a lazy audio context, noise for cards, warm tones for moments,
 * and one mute switch the player owns.
 * How to test: play a hand with sound on, then mute and play another trick.
 *
 * Module purpose: card snap, trick collect, cut, bid, your turn, and Boston
 * should feel
 * like a family table without bought or downloaded samples.
 * Flow: nothing exists until the first user interaction, because browsers
 * rightly refuse surprise audio. App.js then names moments, never samples.
 * Invariants: muted means silent, volume stays modest, and a missing
 * WebAudio implementation never breaks the game.
 * Test location: browser screenshots check the control, ears check the rest.
 */

const MASTER_GAIN = 0.5;
let context = null;
let master = null;
let muted = false;

/* Purpose: create the audio context on first interaction, once, and report
 * its state so a tap can prove unlock. App.js calls this from pointerdown
 * and every control; nothing is created before a real interaction. */
export function wakeSound() {
  const AudioKind = window.AudioContext || window.webkitAudioContext;
  if (context || typeof AudioKind !== 'function') {
    if (context && context.state === 'suspended') context.resume().catch(() => {});
    return context ? context.state : 'unavailable';
  }
  context = new AudioKind();
  master = context.createGain();
  master.gain.value = muted ? 0 : MASTER_GAIN;
  master.connect(context.destination);
  if (context.state === 'suspended') context.resume().catch(() => {});
  return context.state;
}

/* Purpose: report the mute state without changing it, for a toggle label. */
export function isMuted() { return muted; }

/* Purpose: turn all table sound off or on and report the new state. */
export function setMuted(next) {
  muted = Boolean(next);
  if (master) master.gain.setTargetAtTime(muted ? 0 : MASTER_GAIN, context.currentTime, 0.02);
  return muted;
}

/* Purpose: one filtered noise burst, the body of a card snap or slide. */
function noiseBurst(at, seconds, frequency, gainValue) {
  const length = Math.max(1, Math.floor(context.sampleRate * seconds));
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length);
  const source = context.createBufferSource();
  source.buffer = buffer;
  const filter = context.createBiquadFilter();
  filter.type = 'bandpass'; filter.frequency.value = frequency; filter.Q.value = 0.8;
  const gain = context.createGain();
  gain.gain.setValueAtTime(gainValue, at);
  gain.gain.exponentialRampToValueAtTime(0.001, at + seconds);
  source.connect(filter).connect(gain).connect(master);
  source.start(at);
}

/* Purpose: one warm sine tone with a soft attack, for bids and stings. */
function tone(at, frequency, seconds, gainValue, type = 'sine') {
  const osc = context.createOscillator();
  osc.type = type; osc.frequency.value = frequency;
  const gain = context.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(gainValue, at + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
  osc.connect(gain).connect(master);
  osc.start(at); osc.stop(at + seconds + 0.05);
}

/* Purpose: play one named table moment. Unknown names stay silent. */
export function playSound(name) {
  if (!context || muted) return;
  const now = context.currentTime;
  if (name === 'card') {
    noiseBurst(now, 0.09, 2400, 0.5);
    noiseBurst(now + 0.03, 0.06, 900, 0.25);
  } else if (name === 'collect') {
    [0, 0.07, 0.14, 0.21].forEach((offset) => noiseBurst(now + offset, 0.08, 1500, 0.3));
  } else if (name === 'cut') {
    noiseBurst(now, 0.12, 3000, 0.7);
    tone(now, 196, 0.35, 0.22, 'triangle');
    tone(now + 0.05, 392, 0.3, 0.14);
  } else if (name === 'bid') {
    tone(now, 330, 0.18, 0.12);
    tone(now + 0.08, 495, 0.22, 0.1);
  } else if (name === 'turn') {
    // Your move: a soft rising pair, warm and short. It can land many
    // times in a hand, so it stays quieter than a bid and never buzzes.
    tone(now, 440, 0.16, 0.07);
    tone(now + 0.09, 660, 0.2, 0.06);
  } else if (name === 'boston') {
    [262, 330, 392, 523, 659].forEach((f, i) => tone(now + i * 0.11, f, 0.55, 0.14, 'triangle'));
    [0, 0.12, 0.24, 0.4].forEach((offset) => noiseBurst(now + offset, 0.1, 4200, 0.12));
  } else if (name === 'set') {
    tone(now, 220, 0.4, 0.12, 'triangle');
    tone(now + 0.14, 175, 0.5, 0.12, 'triangle');
  }
}
