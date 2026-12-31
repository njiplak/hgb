#!/usr/bin/env bun
// Synthesizes the soundtrack from the same timeline the scenes use.
// Usage: bun examples/launch/make-audio.mjs [out.wav]
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {ACT, BEAT, COMMAND, DROP, FPS, KEYSTROKES, POSTER, REVEAL, SLAMS, TERMINAL, WORDS} from './timeline.ts';

const RATE = 44100;
const TAU = 2 * Math.PI;
// Motion Canvas exports one frame past the end.
const LENGTH = Math.ceil((ACT.end + 1 / FPS) * RATE);
const PEAK = 10 ** (-3 / 20);

const bus = () => [new Float32Array(LENGTH), new Float32Array(LENGTH)];
const music = bus(); // ducked by every hit
const hits = bus();
const send = bus(); // into the reverb

let seed = 0x2f6e2b1;
const noise = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 2 ** 31 - 1;
};
const midi = note => 440 * 2 ** ((note - 69) / 12);
const saw = phase => 2 * (phase - Math.floor(phase + 0.5));

/** Adds `sample(t, k)` for `length` seconds; k runs from 0 to 1. `pan` is -1 to 1, `wet` goes to the reverb. */
function add(target, at, length, gain, sample, {pan = 0, wet = 0} = {}) {
  const from = Math.round(at * RATE);
  const count = Math.round(length * RATE);
  const [l, r] = [Math.cos(((pan + 1) * Math.PI) / 4), Math.sin(((pan + 1) * Math.PI) / 4)];
  for (let i = 0; i < count && from + i < LENGTH; i++) {
    if (from + i < 0) continue;
    // Two milliseconds at both ends, against clicks.
    const edge = Math.min(1, i / 88, (count - i) / 88);
    const v = sample(i / RATE, i / count) * gain * edge;
    target[0][from + i] += v * l;
    target[1][from + i] += v * r;
    send[0][from + i] += v * l * wet;
    send[1][from + i] += v * r * wet;
  }
}

/** State-variable filter; returns [low, band, high]. */
function filter() {
  let low = 0;
  let band = 0;
  return (input, cutoff, q) => {
    const f = 2 * Math.sin((Math.PI * Math.min(cutoff, 7000)) / RATE);
    low += f * band;
    const high = input - low - band / q;
    band += f * high;
    return [low, band, high];
  };
}

// ---- Instruments -----------------------------------------------------------

function kick(at, gain = 0.8) {
  add(hits, at, 0.32, gain, t => Math.sin(TAU * (46 * t + 5.2 * (1 - Math.exp(-t * 34)))) * Math.exp(-t * 11));
}
function hat(at, gain = 0.07, pan = 0) {
  const f = filter();
  add(hits, at, 0.05, gain, t => f(noise(), 6800, 0.8)[2] * Math.exp(-t * 95), {pan});
}
function tick(at, gain = 0.14, pitch = 3200, pan = 0) {
  add(hits, at, 0.035, gain, t => (Math.sin(TAU * pitch * t) + 0.4 * Math.sin(TAU * pitch * 2.7 * t)) * Math.exp(-t * 170), {pan, wet: 0.12});
}
function key(at, space) {
  const f = filter();
  const pan = (noise() * 0.35);
  const body = (space ? 180 : 290) + 40 * noise();
  add(hits, at, 0.06, space ? 0.3 : 0.24, t => f(noise(), 2600, 1.4)[1] * Math.exp(-t * 210) + 0.45 * Math.sin(TAU * body * t) * Math.exp(-t * 95), {pan, wet: 0.08});
}
/** Falling sine under a hit. */
function sub(at, gain = 0.9, length = 1.3) {
  add(hits, at, length, gain, t => Math.tanh(1.5 * Math.sin(TAU * (34 * t + 7.5 * (1 - Math.exp(-t * 9))))) * Math.exp(-t * 2.6));
}
function crash(at, gain = 0.3) {
  for (const pan of [-0.7, 0.7]) {
    const f = filter();
    add(hits, at, 0.9, gain, t => f(noise(), 5200 * Math.exp(-t * 2.4) + 300, 0.9)[1] * Math.exp(-t * 5), {pan, wet: 0.5});
  }
}
function slam(at, gain = 1) {
  sub(at, 0.85 * gain);
  crash(at, 0.3 * gain);
  add(hits, at, 0.12, 0.45 * gain, t => noise() * Math.exp(-t * 60), {wet: 0.3});
}
/** Torn digital noise, new texture every frame of the picture. */
function glitch(from, to) {
  for (let i = 0; from + i / FPS < to - 1e-6; i++) {
    const kind = Math.abs(noise());
    const hold = 6 + Math.floor(Math.abs(noise()) * 50);
    const pitch = 90 + 1500 * Math.abs(noise()) ** 2;
    const k = i / ((to - from) * FPS);
    let held = 0;
    let n = 0;
    add(hits, from + i / FPS, 1 / FPS, 0.13 + 0.13 * k, t => {
      if (n++ % hold === 0) held = noise();
      return kind < 0.55 ? held : Math.sign(Math.sin(TAU * pitch * t)) * 0.6 + held * 0.3;
    }, {pan: noise() * 0.8, wet: 0.1});
  }
}
function riser(from, to, gain = 0.12) {
  const f = filter();
  add(hits, from, to - from, gain, (t, k) => f(noise(), 300 + 5500 * k * k, 2.5)[1] * k * k, {wet: 0.3});
}
/** Detuned saws through a resonant low-pass whose cutoff follows `sweep(t, k)`. */
function pad(at, length, notes, gain, sweep, {attack = 0.4, release = 0.5, q = 1.6} = {}) {
  notes.forEach((note, i) => {
    for (const [pan, detune] of [[-0.6, 0.997], [0.6, 1.003]]) {
      const f = filter();
      const hz = midi(note) * detune;
      const start = Math.abs(noise());
      add(music, at, length, gain / Math.sqrt(notes.length), (t, k) => {
        const envelope = Math.min(1, t / attack, (length - t) / release);
        return f(saw(hz * t + start) + 0.5 * saw(hz * 0.5 * t), sweep(t, k), q)[0] * envelope;
      }, {pan: pan * (i % 2 ? 1 : -1), wet: 0.35});
    }
  });
}
function pulse(at, note, gain = 0.3) {
  const f = filter();
  const hz = midi(note);
  add(music, at, 0.22, gain, t => f(saw(hz * t) + saw(hz * 1.005 * t), 140 + 1300 * Math.exp(-t * 22), 2.4)[0] * Math.exp(-t * 9));
}

// ---- Score: D minor, 120 BPM -----------------------------------------------

const D1 = 26;
/** Moments that everything else makes room for. */
const slams = [ACT.reveal + REVEAL.hit];
/** Stretches of blood, where the beat runs: [from, to, root]. */
const sections = [[ACT.reveal + REVEAL.hit, ACT.hemoglobin, 0], [ACT.hemoglobin, ACT.benchmarks, 0]];

// Act 1
[0, 0.4, 0.65].forEach((at, i) => tick(at, 0.16, 1800 + 500 * i));
tick(REVEAL.underline, 0.16, 3400);
for (let at = 0; at < REVEAL.glitch; at += BEAT / 2) tick(at, 0.05, 4200, at % BEAT ? 0.4 : -0.4);
riser(0.9, REVEAL.hit);
glitch(REVEAL.glitch, REVEAL.hit);
slam(REVEAL.tagline, 0.5);

// Act 2
SLAMS.forEach(at => slams.push(ACT.hemoglobin + at));

// Act 3
for (let i = 0; i < DROP.count; i++) {
  const at = ACT.benchmarks + i * DROP.length;
  add(hits, at, 0.08, 0.3, t => noise() * Math.exp(-t * 80), {wet: 0.2});
  // The clock runs through all four white halves.
  for (let j = 0; at + j / 12 < at + DROP.glitch; j++) tick(at + j / 12, j % 3 ? 0.06 : 0.13, j % 3 ? 3600 : 2700, j % 2 ? 0.35 : -0.35);
  riser(at + 0.5, at + DROP.hit, 0.08);
  glitch(at + DROP.glitch, at + DROP.hit);
  slams.push(at + DROP.hit);
  sections.push([at + DROP.hit, at + DROP.length, [0, -4, 3, -2][i]]);
}

// Act 4
for (let i = 0; i < POSTER.count; i++) {
  const at = ACT.posters + i * POSTER.cut;
  tick(at, 0.3, 2400 + 300 * i, i % 2 ? 0.4 : -0.4);
  kick(at, 0.9);
  add(hits, at, 0.18, 0.2, t => saw(midi(38 + [0, 3, 5, 7][i]) * t) * Math.exp(-t * 16), {wet: 0.4});
  for (let j = 1; j < 4; j++) hat(at + (j * POSTER.cut) / 4, 0.1, j % 2 ? 0.5 : -0.5);
}
const words = ACT.posters + WORDS.start;
for (let i = 0; i < WORDS.count; i++) slams.push(words + i * WORDS.step);
slams.push(ACT.posters + WORDS.lockup);
sections.push([words, ACT.terminal, 0]);

// Act 5
add(hits, ACT.terminal + TERMINAL.strike, 0.22, 0.2, (t, k) => noise() * Math.sin(Math.PI * k) ** 2 * 0.6, {wet: 0.3});
KEYSTROKES.forEach((at, i) => key(ACT.terminal + at, COMMAND[i] === ' '));
riser(ACT.terminal + 2.6, ACT.terminal + TERMINAL.punch, 0.12);
slams.push(ACT.terminal + TERMINAL.punch);
sections.push([ACT.terminal + TERMINAL.punch, ACT.closing, -4]);

// Act 6: the only major chord of the film.
slams.push(ACT.closing);
pad(ACT.closing, ACT.end - ACT.closing, [38, 45, 50, 54, 57, 64, 69], 0.42, t => 260 + 3000 * Math.exp(-((t - 0.7) ** 2) / 0.5) + 500 * Math.exp(-t), {attack: 0.03, release: 2.2, q: 2.6});
[74, 78, 81, 86].forEach((note, i) =>
  add(music, ACT.closing + 1 + i * BEAT / 2, 1.8, 0.07, t => Math.sin(TAU * midi(note) * t) * Math.exp(-t * 3), {pan: i % 2 ? 0.5 : -0.5, wet: 0.9}));

// The drone lies under everything up to the last chord.
pad(0, ACT.closing + 0.1, [D1 + 12, D1 + 19], 0.2, t => 190 + 90 * Math.sin(t * 0.7), {attack: 1.5, release: 0.1});

for (const at of slams) slam(at);
for (const [from, to, shift] of sections) {
  pad(from, to - from, [38, 41, 45, 52].map(note => note + shift), 0.24, t => 320 + 1500 * Math.exp(-t * 1.6) + 160 * Math.sin(t * 2.2), {attack: 0.02, release: 0.12, q: 2});
  for (let i = 0; from + (i * BEAT) / 2 < to - 0.05; i++) {
    const at = from + (i * BEAT) / 2;
    if (i % 2 === 0 && i > 0) kick(at, 0.7);
    if (i % 2 === 1) hat(at, 0.08, 0.2);
    pulse(at, D1 + 12 + shift + (i % 8 === 7 ? 12 : 0), i % 2 ? 0.3 : 0.18);
  }
}

// ---- Mix -------------------------------------------------------------------

// The music dips at every hit and comes back within a third of a second.
const duck = new Float32Array(LENGTH).fill(1);
for (const at of slams) {
  const from = Math.round(at * RATE);
  for (let i = 0; i < 0.35 * RATE && from + i < LENGTH; i++) duck[from + i] = Math.min(duck[from + i], 0.35 + 0.65 * (i / (0.35 * RATE)));
}

/** Four combs and two all-passes per side. */
function reverb(input, combs) {
  const out = new Float32Array(LENGTH);
  for (const size of combs) {
    const line = new Float32Array(size);
    let damped = 0;
    for (let i = 0; i < LENGTH; i++) {
      const delayed = line[i % size];
      damped += 0.45 * (delayed - damped);
      line[i % size] = input[i] + damped * 0.8;
      out[i] += delayed * 0.25;
    }
  }
  for (const size of [556, 225]) {
    const line = new Float32Array(size);
    for (let i = 0; i < LENGTH; i++) {
      const delayed = line[i % size];
      const v = out[i] + delayed * 0.5;
      line[i % size] = v;
      out[i] = delayed - v * 0.5;
    }
  }
  return out;
}
const wet = [reverb(send[0], [1557, 1617, 1491, 1422]), reverb(send[1], [1580, 1640, 1514, 1445])];

const fade = i => Math.min(1, (LENGTH - i) / (0.5 * RATE));
const mixed = [0, 1].map(c => {
  let slow = 0;
  return Float32Array.from({length: LENGTH}, (_, i) => {
    const v = music[c][i] * duck[i] + hits[c][i] + wet[c][i] * 0.55;
    slow += 0.0028 * (v - slow); // removes what is below 20 Hz
    return Math.tanh((v - slow) * 1.1) * fade(i);
  });
});
let loudest = 0;
for (const side of mixed) for (const v of side) loudest = Math.max(loudest, Math.abs(v));
const gain = PEAK / loudest;

const wav = Buffer.alloc(44 + LENGTH * 4);
wav.write('RIFF', 0);
wav.writeUInt32LE(36 + LENGTH * 4, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); // PCM
wav.writeUInt16LE(2, 22); // stereo
wav.writeUInt32LE(RATE, 24);
wav.writeUInt32LE(RATE * 4, 28);
wav.writeUInt16LE(4, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(LENGTH * 4, 40);
let squares = 0;
for (let i = 0; i < LENGTH; i++) {
  for (let c = 0; c < 2; c++) {
    const v = mixed[c][i] * gain;
    squares += v * v;
    wav.writeInt16LE(Math.round(v * 32767), 44 + 4 * i + 2 * c);
  }
}
const out = resolve(process.argv[2] ?? 'out/hgb-launch-audio.wav');
mkdirSync(dirname(out), {recursive: true});
writeFileSync(out, wav);
const db = v => (20 * Math.log10(v)).toFixed(1);
console.log(`${out}: ${(LENGTH / RATE).toFixed(2)} s, peak ${db(PEAK)} dBFS, RMS ${db(Math.sqrt(squares / LENGTH / 2))} dBFS`);
