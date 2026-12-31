// Clean-room implementation of the parts of `@motion-canvas/core` that scenes
// use: value types, signals, threads, flow control and easing.

// ---- Reactivity ------------------------------------------------------------

// Every observable change bumps one global version. Values computed from
// functions are memoized per version, and an unchanged version means the
// previous frame can be reused as is.
let version = 1;
/** Set once a scene reads the clock: its frames then change without a signal write. */
let clockRead = false;

export const currentVersion = () => version;
export const touch = () => void version++;
export const consumesClock = () => clockRead;

export type SignalValue<T> = T | (() => T);
export type TimingFunction = (value: number, from?: number, to?: number) => number;
export type InterpolationFunction<T> = (from: T, to: T, value: number, ...rest: any[]) => T;
export type ThreadGenerator = Generator<any, any, any>;

const identity = (value: any) => value;

export function isSame(a: any, b: any): boolean {
  if (a === b) return true;
  if (a instanceof Vector2) return b instanceof Vector2 && a.x === b.x && a.y === b.y;
  if (a instanceof Color) return b instanceof Color && a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
  return a !== a && b !== b;
}

/** Storage behind a signal: a plain value, or a function memoized per version. */
export class Cell {
  value: any;
  fn: (() => any) | null = null;
  parse: (raw: any) => any;
  private seen = 0;

  constructor(raw: any, parse: (raw: any) => any = identity) {
    this.parse = parse;
    if (typeof raw === 'function') this.fn = raw;
    else this.value = parse(raw);
  }

  read(): any {
    if (this.fn !== null && this.seen !== version) {
      const at = version;
      this.value = this.parse(this.fn());
      this.seen = at;
    }
    return this.value;
  }

  write(raw: any): void {
    if (typeof raw === 'function') {
      this.fn = raw;
      this.seen = 0;
      version++;
      return;
    }
    const value = this.parse(raw);
    if (this.fn === null && isSame(this.value, value)) return;
    this.fn = null;
    this.value = value;
    version++;
  }
}

export interface SignalOps {
  get(): any;
  set(raw: any): void;
  parse(raw: any): any;
  lerp: InterpolationFunction<any>;
}

function* tweenSignal(ops: SignalOps, raw: any, seconds: number, timing: TimingFunction, lerp: InterpolationFunction<any>) {
  const from = ops.get();
  const to = ops.parse(unwrap(raw));
  yield* tween(seconds, value => ops.set(lerp(from, to, timing(value))));
}

/** A tween that more steps can be chained to: `signal(1, 0.5).to(0, 0.5)`. */
function createQueue(ops: SignalOps, timing: TimingFunction = easeInOutCubic, lerp = ops.lerp): any {
  const initial = ops.get();
  const steps: ThreadGenerator[] = [];
  const task: any = (function* () {
    while (steps.length > 0) yield* steps.shift()!;
  })();
  const push = (step: ThreadGenerator) => (steps.push(step), task);
  task.to = (value: any, seconds: number, t = timing, l = lerp) => push(tweenSignal(ops, value, seconds, t, l));
  task.back = (seconds: number, t = timing, l = lerp) => push(tweenSignal(ops, initial, seconds, t, l));
  task.wait = (seconds: number) => push(waitFor(seconds));
  task.run = (step: ThreadGenerator) => push(step);
  task.do = (callback: () => void) =>
    push(
      (function* () {
        callback();
      })(),
    );
  return task;
}

/** Wraps get/set into the callable `signal()`, `signal(value)`, `signal(value, seconds)`. */
export function callable(ops: SignalOps, owner?: any): any {
  const signal: any = (value?: any, seconds?: number, timing?: TimingFunction, lerp?: InterpolationFunction<any>) => {
    if (value === undefined) return ops.get();
    if (seconds === undefined) {
      ops.set(value);
      return owner === undefined ? signal : owner;
    }
    return createQueue(ops, timing, lerp).to(value, seconds);
  };
  return signal;
}

export function cellSignal(cell: Cell, lerp: InterpolationFunction<any>, owner?: any): any {
  const signal = callable(
    { get: () => cell.read(), set: raw => cell.write(raw), parse: cell.parse, lerp },
    owner,
  );
  const raw = cell.fn ?? cell.value;
  signal.reset = () => (cell.write(raw), owner === undefined ? signal : owner);
  signal.save = () => (cell.write(cell.read()), owner === undefined ? signal : owner);
  return signal;
}

/** Two cells seen as one vector, with `.x` and `.y` signals of their own. */
export function vectorSignal(x: Cell, y: Cell, owner?: any, lerp: InterpolationFunction<any> = Vector2.lerp): any {
  const signal = callable(
    {
      get: () => new Vector2(x.read(), y.read()),
      set: raw => writeVector(x, y, raw),
      parse: toVector,
      lerp,
    },
    owner,
  );
  signal.x = cellSignal(x, map, owner);
  signal.y = cellSignal(y, map, owner);
  return signal;
}

export function writeVector(x: Cell, y: Cell, raw: any): void {
  if (typeof raw === 'function') {
    const both = new Cell(raw, toVector);
    x.write(() => both.read().x);
    y.write(() => both.read().y);
  } else {
    const value = toVector(raw);
    x.write(value.x);
    y.write(value.y);
  }
}

export function createSignal<T = any>(initial?: SignalValue<T>, interpolation: InterpolationFunction<any> = deepLerp, owner?: any): any {
  return cellSignal(new Cell(initial), interpolation, owner);
}
export const createComputed = <T>(factory: () => T): (() => T) => {
  const cell = new Cell(factory);
  return () => cell.read();
};

export const unwrap = (value: any) => (typeof value === 'function' ? value() : value);
export const isReactive = (value: any): boolean => typeof value === 'function';

// ---- Vector2 ---------------------------------------------------------------

export type PossibleVector2 = any;

/** Shared, read-only parse: callers never mutate vectors. */
export const toVector = (raw: any): Vector2 => (raw instanceof Vector2 ? raw : new Vector2(raw));

export class Vector2 {
  static readonly zero = new Vector2(0, 0);
  static readonly one = new Vector2(1, 1);
  static readonly right = new Vector2(1, 0);
  static readonly left = new Vector2(-1, 0);
  static readonly up = new Vector2(0, 1);
  static readonly down = new Vector2(0, -1);
  static readonly top = new Vector2(0, -1);
  static readonly bottom = new Vector2(0, 1);
  static readonly topLeft = new Vector2(-1, -1);
  static readonly topRight = new Vector2(1, -1);
  static readonly bottomLeft = new Vector2(-1, 1);
  static readonly bottomRight = new Vector2(1, 1);

  static createSignal(initial?: any, interpolation: any = Vector2.lerp, owner?: any): any {
    const x = new Cell(0);
    const y = new Cell(0);
    writeVector(x, y, initial ?? 0);
    return vectorSignal(x, y, owner, interpolation);
  }
  static lerp(from: any, to: any, value: number | Vector2): Vector2 {
    const vx = typeof value === 'number' ? value : value.x;
    const vy = typeof value === 'number' ? value : value.y;
    return new Vector2(from.x + (to.x - from.x) * vx, from.y + (to.y - from.y) * vy);
  }
  static fromScalar = (value: number) => new Vector2(value, value);
  static fromRadians = (radians: number) => new Vector2(Math.cos(radians), Math.sin(radians));
  static fromDegrees = (degrees: number) => Vector2.fromRadians(degrees * DEG2RAD);
  static radians = (x: number, y: number) => Math.atan2(y, x);
  static degrees = (x: number, y: number) => Math.atan2(y, x) * RAD2DEG;
  static magnitude = (x: number, y: number) => Math.sqrt(x * x + y * y);
  static squaredMagnitude = (x: number, y: number) => x * x + y * y;
  static angleBetween = (u: Vector2, v: Vector2) =>
    Math.acos(clamp(-1, 1, u.dot(v) / (u.magnitude * v.magnitude))) * (u.cross(v) >= 0 ? 1 : -1);

  x: number;
  y: number;

  constructor(x?: any, y?: number) {
    this.x = 0;
    this.y = 0;
    if (typeof x === 'number') {
      this.x = x;
      this.y = y === undefined ? x : y;
    } else if (Array.isArray(x)) {
      this.x = x[0];
      this.y = x[1] ?? x[0];
    } else if (x !== undefined && x !== null) {
      this.x = x.x ?? x.width ?? 0;
      this.y = x.y ?? x.height ?? 0;
    }
  }

  get width() { return this.x; }
  get height() { return this.y; }
  get magnitude() { return Math.sqrt(this.x * this.x + this.y * this.y); }
  get squaredMagnitude() { return this.x * this.x + this.y * this.y; }
  get normalized() {
    const length = this.magnitude;
    return length === 0 ? Vector2.zero : new Vector2(this.x / length, this.y / length);
  }
  get safe() { return new Vector2(this.x || 0, this.y || 0); }
  get flipped() { return new Vector2(-this.x, -this.y); }
  get floored() { return new Vector2(Math.floor(this.x), Math.floor(this.y)); }
  get rounded() { return new Vector2(Math.round(this.x), Math.round(this.y)); }
  get ceiled() { return new Vector2(Math.ceil(this.x), Math.ceil(this.y)); }
  get perpendicular() { return new Vector2(this.y, -this.x); }
  get radians() { return Math.atan2(this.y, this.x); }
  get degrees() { return Math.atan2(this.y, this.x) * RAD2DEG; }
  get ctg() { return this.x / this.y; }

  lerp(to: Vector2, value: any) { return Vector2.lerp(this, to, value); }
  scale(value: number) { return new Vector2(this.x * value, this.y * value); }
  mul(other: any) { const o = toVector(other); return new Vector2(this.x * o.x, this.y * o.y); }
  div(other: any) { const o = toVector(other); return new Vector2(this.x / o.x, this.y / o.y); }
  add(other: any) { const o = toVector(other); return new Vector2(this.x + o.x, this.y + o.y); }
  sub(other: any) { const o = toVector(other); return new Vector2(this.x - o.x, this.y - o.y); }
  mod(other: any) { const o = toVector(other); return new Vector2(this.x % o.x, this.y % o.y); }
  dot(other: any) { const o = toVector(other); return this.x * o.x + this.y * o.y; }
  cross(other: any) { const o = toVector(other); return this.x * o.y - this.y * o.x; }
  addX(value: number) { return new Vector2(this.x + value, this.y); }
  addY(value: number) { return new Vector2(this.x, this.y + value); }
  map(callback: (value: number, index: number) => number) { return new Vector2(callback(this.x, 0), callback(this.y, 1)); }
  /** Rotates by `angle` degrees around `center`. */
  rotate(angle: number, center: any = Vector2.zero) {
    const c = toVector(center);
    const cos = Math.cos(angle * DEG2RAD);
    const sin = Math.sin(angle * DEG2RAD);
    const x = this.x - c.x;
    const y = this.y - c.y;
    return new Vector2(c.x + x * cos - y * sin, c.y + x * sin + y * cos);
  }
  transformAsPoint(m: any) { return new Vector2(m.a * this.x + m.c * this.y + m.e, m.b * this.x + m.d * this.y + m.f); }
  transform(m: any) { return new Vector2(m.a * this.x + m.c * this.y, m.b * this.x + m.d * this.y); }
  exactlyEquals(other: Vector2) { return this.x === other.x && this.y === other.y; }
  equals(other: Vector2, threshold = 1e-6) { return Math.abs(this.x - other.x) <= threshold && Math.abs(this.y - other.y) <= threshold; }
  toArray() { return [this.x, this.y]; }
  toString() { return `Vector2(${this.x}, ${this.y})`; }
  serialize() { return { x: this.x, y: this.y }; }
}

// ---- Color -----------------------------------------------------------------

export type PossibleColor = any;

const NAMED: Record<string, string> = {
  black: '000000', white: 'ffffff', red: 'ff0000', green: '008000', blue: '0000ff', yellow: 'ffff00',
  cyan: '00ffff', aqua: '00ffff', magenta: 'ff00ff', fuchsia: 'ff00ff', gray: '808080', grey: '808080',
  silver: 'c0c0c0', maroon: '800000', olive: '808000', lime: '00ff00', teal: '008080', navy: '000080',
  purple: '800080', orange: 'ffa500', pink: 'ffc0cb', brown: 'a52a2a', gold: 'ffd700', coral: 'ff7f50',
  crimson: 'dc143c', indigo: '4b0082', violet: 'ee82ee', salmon: 'fa8072', tomato: 'ff6347', khaki: 'f0e68c',
  lightgray: 'd3d3d3', lightgrey: 'd3d3d3', darkgray: 'a9a9a9', darkgrey: 'a9a9a9', lightblue: 'add8e6',
  lightgreen: '90ee90', skyblue: '87ceeb', steelblue: '4682b4', royalblue: '4169e1', dodgerblue: '1e90ff',
  turquoise: '40e0d0', orchid: 'da70d6', plum: 'dda0dd', tan: 'd2b48c', beige: 'f5f5dc', ivory: 'fffff0',
  hotpink: 'ff69b4', limegreen: '32cd32', forestgreen: '228b22', seagreen: '2e8b57', darkred: '8b0000',
  darkblue: '00008b', darkgreen: '006400', darkorange: 'ff8c00', firebrick: 'b22222', slategray: '708090',
  whitesmoke: 'f5f5f5',
};

const round2 = (value: number) => Math.round(value * 100) / 100;

function parseHex(hex: string): number[] | null {
  if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return null;
  const wide = hex.length < 6 ? hex.replace(/./g, '$&$&') : hex;
  const at = (i: number) => parseInt(wide.slice(i, i + 2), 16);
  // The alpha byte is read with two decimals, as the original color library does.
  return [at(0), at(2), at(4), wide.length === 8 ? round2(at(6) / 255) : 1];
}

function hslToRgb(h: number, s: number, l: number): number[] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hue = ((((h || 0) % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hue % 2) - 1));
  const [r, g, b] = hue < 1 ? [c, x, 0] : hue < 2 ? [x, c, 0] : hue < 3 ? [0, c, x] : hue < 4 ? [0, x, c] : hue < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

function rgbToHsl(r: number, g: number, b: number): number[] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return [NaN, 0, l];
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, l < 0.5 ? d / (max + min) : d / (2 - max - min), l];
}

function parseColor(text: string): number[] {
  const source = text.trim().toLowerCase();
  if (source === 'transparent') return [0, 0, 0, 0];
  const hex = parseHex(source[0] === '#' ? source.slice(1) : NAMED[source] ?? '');
  if (hex) return hex;
  const call = /^(rgb|hsl)a?\(([^)]*)\)$/.exec(source);
  if (call) {
    const parts = call[2].split(/[\s,/]+/).filter(Boolean);
    const number = (i: number, full: number) => (parts[i].endsWith('%') ? (parseFloat(parts[i]) / 100) * full : parseFloat(parts[i]));
    if (parts.length === 3 || parts.length === 4) {
      const a = parts.length === 4 ? number(3, 1) : 1;
      const rgb = call[1] === 'rgb' ? [number(0, 255), number(1, 255), number(2, 255)] : hslToRgb(parseFloat(parts[0]), number(1, 1), number(2, 1));
      if (![...rgb, a].some(Number.isNaN)) return [...rgb, a];
    }
  }
  throw new Error(`Unknown color: ${text}`);
}

// CIE Lab with a D65 white point.
const XN = 0.95047;
const ZN = 1.08883;
const T0 = 4 / 29;
const T1 = 6 / 29;
const T2 = 3 * T1 * T1;
const T3 = T1 * T1 * T1;

function rgbToLab(r: number, g: number, b: number): number[] {
  const lin = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const f = (t: number) => (t > T3 ? Math.cbrt(t) : t / T2 + T0);
  r = lin(r); g = lin(g); b = lin(b);
  const x = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / XN);
  const y = f(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
  const z = f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / ZN);
  return [Math.max(0, 116 * y - 16), 500 * (x - y), 200 * (y - z)];
}

function labToRgb(l: number, a: number, b: number): number[] {
  const f = (t: number) => (t > T1 ? t * t * t : T2 * (t - T0));
  const gamma = (v: number) => 255 * (v <= 0.00304 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
  const fy = (l + 16) / 116;
  const x = XN * f(fy + a / 500);
  const y = f(fy);
  const z = ZN * f(fy - b / 200);
  return [
    gamma(3.2404542 * x - 1.5371385 * y - 0.4985314 * z),
    gamma(-0.969266 * x + 1.8760108 * y + 0.041556 * z),
    gamma(0.0556434 * x - 0.2040259 * y + 1.0572252 * z),
  ];
}

function rgbToLch(r: number, g: number, b: number): number[] {
  const [l, a, bb] = rgbToLab(r, g, b);
  const c = Math.sqrt(a * a + bb * bb);
  // Greys have no hue.
  const h = Math.round(c * 10000) === 0 ? NaN : (Math.atan2(bb, a) * RAD2DEG + 360) % 360;
  return [l, c, h];
}

function lchToRgb(l: number, c: number, h: number): number[] {
  const hue = Number.isNaN(h) ? 0 : h * DEG2RAD;
  return labToRgb(l, Math.cos(hue) * c, Math.sin(hue) * c);
}

function lerpHue(from: number, to: number, t: number): number {
  if (Number.isNaN(from)) return to;
  if (Number.isNaN(to)) return from;
  const turn = to - from > 180 ? to - from - 360 : from - to > 180 ? to - from + 360 : to - from;
  return from + t * turn;
}

const colorCache = new Map<string, Color>();

export class Color {
  r = 0;
  g = 0;
  b = 0;
  a = 1;
  private bits = -1;

  constructor(value?: any, g?: number, b?: number, a = 1) {
    if (typeof value === 'string') [this.r, this.g, this.b, this.a] = parseColor(value);
    else if (typeof value === 'number' && g !== undefined) {
      this.r = value;
      this.g = g;
      this.b = b!;
      this.a = a;
    } else if (typeof value === 'number') {
      this.r = (value >> 16) & 255;
      this.g = (value >> 8) & 255;
      this.b = value & 255;
    } else if (value) {
      this.r = value.r;
      this.g = value.g;
      this.b = value.b;
      this.a = value.a ?? 1;
    }
  }

  static from(value: any): Color {
    if (value instanceof Color) return value;
    if (typeof value !== 'string') return new Color(value);
    let color = colorCache.get(value);
    if (!color) {
      if (colorCache.size >= 4096) colorCache.clear();
      colorCache.set(value, (color = new Color(value)));
    }
    return color;
  }

  static lerp(from: any, to: any, value: number, space = 'lch'): Color {
    // A missing color fades from or to a transparent copy of the other one.
    const a = from == null ? (to == null ? new Color('transparent') : Color.from(to).alpha(0)) : Color.from(from);
    const b = to == null ? a.alpha(0) : Color.from(to);
    const mix = (x: number, y: number) => x + value * (y - x);
    const alpha = mix(a.a, b.a);
    if (space === 'rgb') return new Color(mix(a.r, b.r), mix(a.g, b.g), mix(a.b, b.b), alpha);
    if (space === 'lrgb') {
      const square = (x: number, y: number) => Math.sqrt(x * x * (1 - value) + y * y * value);
      return new Color(square(a.r, b.r), square(a.g, b.g), square(a.b, b.b), alpha);
    }
    let rgb: number[];
    if (space === 'lab') {
      const p = rgbToLab(a.r, a.g, a.b);
      const q = rgbToLab(b.r, b.g, b.b);
      rgb = labToRgb(mix(p[0], q[0]), mix(p[1], q[1]), mix(p[2], q[2]));
    } else if (space === 'hsl') {
      const p = rgbToHsl(a.r, a.g, a.b);
      const q = rgbToHsl(b.r, b.g, b.b);
      rgb = hslToRgb(lerpHue(p[0], q[0], value), mix(p[1], q[1]), mix(p[2], q[2]));
    } else if (space === 'lch' || space === 'hcl') {
      const p = rgbToLch(a.r, a.g, a.b);
      const q = rgbToLch(b.r, b.g, b.b);
      rgb = lchToRgb(mix(p[0], q[0]), mix(p[1], q[1]), lerpHue(p[2], q[2], value));
    } else {
      throw new Error(`Color space "${space}" is not supported by the native renderer`);
    }
    return new Color(rgb[0], rgb[1], rgb[2], alpha);
  }
  static createLerp = (space: string) => (from: any, to: any, value: number) => Color.lerp(from, to, value, space);
  static createSignal(initial?: any, interpolation: any = Color.lerp): any {
    return cellSignal(new Cell(initial, toColor), interpolation);
  }

  /** RGBA8888, red in the top byte. */
  packed(): number {
    if (this.bits < 0) {
      const byte = (v: number) => (v > 0 ? (v >= 255 ? 255 : Math.round(v)) : 0);
      this.bits = byte(this.r) * 0x1000000 + byte(this.g) * 0x10000 + byte(this.b) * 0x100 + byte(this.a * 255);
    }
    return this.bits;
  }

  alpha(): number;
  alpha(value: number): Color;
  alpha(value?: number): any {
    return value === undefined ? this.a : new Color(this.r, this.g, this.b, value);
  }
  brighten(amount = 1): Color {
    const [l, a, b] = rgbToLab(this.r, this.g, this.b);
    const [r, g, bb] = labToRgb(l + 18 * amount, a, b);
    return new Color(r, g, bb, this.a);
  }
  darken(amount = 1): Color { return this.brighten(-amount); }
  lerp(to: any, value: number, space?: string): Color { return Color.lerp(this, to, value, space); }
  rgba(): number[] { return [...this.rgb(), this.a]; }
  rgb(): number[] { return [this.r, this.g, this.b].map(v => Math.round(clamp(0, 255, v))); }
  hex(): string {
    const byte = (v: number) => v.toString(16).padStart(2, '0');
    return '#' + this.rgb().map(byte).join('') + (this.a < 1 ? byte(Math.round(this.a * 255)) : '');
  }
  css(): string {
    const rgb = this.rgb().join(',');
    return this.a < 1 ? `rgba(${rgb},${this.a})` : `rgb(${rgb})`;
  }
  serialize(): string { return this.css(); }
  toString(): string { return this.hex(); }
}

export const toColor = (raw: any): Color | null => (raw === null || raw === undefined ? null : Color.from(raw));

// ---- Math and interpolation ------------------------------------------------

export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;

export const map = (from: number, to: number, value: number) => from + (to - from) * value;
export const clamp = (min: number, max: number, value: number) => (value < min ? min : value > max ? max : value);
export const remap = (fromIn: number, toIn: number, fromOut: number, toOut: number, value: number) =>
  fromOut + ((value - fromIn) * (toOut - fromOut)) / (toIn - fromIn);
export function clampRemap(fromIn: number, toIn: number, fromOut: number, toOut: number, value: number): number {
  const mapped = remap(fromIn, toIn, fromOut, toOut, value);
  return fromOut > toOut ? clamp(toOut, fromOut, mapped) : clamp(fromOut, toOut, mapped);
}
export const range = (length: number) => Array.from({ length }, (_, i) => i);

export function textLerp(from: string, to: string, value: number): string {
  if (value <= 0) return from;
  if (value >= 1) return to;
  // The new text overwrites the old one from the left.
  const typed = Math.round(to.length * value);
  return to.slice(0, typed) + from.slice(Math.round(from.length * value));
}

export function deepLerp(from: any, to: any, value: number): any {
  if (value === 0) return from;
  if (value === 1) return to;
  if (typeof from === 'number' && typeof to === 'number') return from + (to - from) * value;
  if (typeof from === 'string' && typeof to === 'string') return textLerp(from, to, value);
  if (from && to && typeof from === 'object' && typeof to === 'object') {
    if (typeof from.lerp === 'function') return from.lerp(to, value);
    if (Array.isArray(from) && Array.isArray(to)) {
      return from.length === to.length ? from.map((item, i) => deepLerp(item, to[i], value)) : value < 0.5 ? from : to;
    }
    if (!Array.isArray(from) && !Array.isArray(to)) {
      const result: any = {};
      for (const key of Object.keys(from)) if (key in to) result[key] = deepLerp(from[key], to[key], value);
      return result;
    }
  }
  return value < 0.5 ? from : to;
}

// ---- Easing ----------------------------------------------------------------

const ease = (curve: (t: number) => number): TimingFunction => (value, from = 0, to = 1) => from + (to - from) * curve(value);
const mirror = (curve: (t: number) => number) => (t: number) => 1 - curve(1 - t);
const both = (curve: (t: number) => number) => (t: number) => (t < 0.5 ? curve(2 * t) / 2 : 1 - curve(2 - 2 * t) / 2);
const power = (n: number) => (t: number) => Math.pow(t, n);
const sine = (t: number) => 1 - Math.cos((t * Math.PI) / 2);
const expo = (t: number) => (t === 0 ? 0 : Math.pow(2, 10 * t - 10));
const circ = (t: number) => 1 - Math.sqrt(Math.max(0, 1 - t * t));

export const createEaseInBack = (s = 1.70158) => ease(t => (s + 1) * t * t * t - s * t * t);
export const createEaseOutBack = (s = 1.70158) => ease(mirror(t => (s + 1) * t * t * t - s * t * t));
export const createEaseInOutBack = (s = 1.70158) => {
  const k = s * 1.525;
  return ease(both(t => t * t * ((k + 1) * t - k)));
};
export const createEaseInElastic = (s = 2.094395) =>
  ease(t => (t === 0 || t === 1 ? t : -Math.pow(2, 10 * t - 10) * Math.sin((t * 10 - 10.75) * s)));
export const createEaseOutElastic = (s = 2.094395) =>
  ease(t => (t === 0 || t === 1 ? t : Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * s) + 1));
export const createEaseOutBounce = (n = 7.5625, d = 2.75) => ease(t => bounce(t, n, d));
const bounce = (t: number, n = 7.5625, d = 2.75): number => {
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75;
  if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375;
  return n * (t -= 2.625 / d) * t + 0.984375;
};

export const linear = ease(t => t);
export const sin = ease(t => Math.sin(t));
export const cos = ease(t => Math.cos(t));
export const easeInSine = ease(sine);
export const easeOutSine = ease(mirror(sine));
export const easeInOutSine = ease(t => (1 - Math.cos(Math.PI * t)) / 2);
export const easeInQuad = ease(power(2));
export const easeOutQuad = ease(mirror(power(2)));
export const easeInOutQuad = ease(both(power(2)));
export const easeInCubic = ease(power(3));
export const easeOutCubic = ease(mirror(power(3)));
export const easeInOutCubic = ease(both(power(3)));
export const easeInQuart = ease(power(4));
export const easeOutQuart = ease(mirror(power(4)));
export const easeInOutQuart = ease(both(power(4)));
export const easeInQuint = ease(power(5));
export const easeOutQuint = ease(mirror(power(5)));
export const easeInOutQuint = ease(both(power(5)));
export const easeInExpo = ease(expo);
export const easeOutExpo = ease(mirror(expo));
export const easeInOutExpo = ease(both(expo));
export const easeInCirc = ease(circ);
export const easeOutCirc = ease(mirror(circ));
export const easeInOutCirc = ease(both(circ));
export const easeInBack = createEaseInBack();
export const easeOutBack = createEaseOutBack();
export const easeInOutBack = createEaseInOutBack();
export const easeInElastic = createEaseInElastic();
export const easeOutElastic = createEaseOutElastic();
export const easeOutBounce = createEaseOutBounce();
export const easeInBounce = ease(mirror(bounce));
export const easeInOutBounce = ease(both(mirror(bounce)));

// ---- Threads ---------------------------------------------------------------

/**
 * One running generator. `fixed` is the time of the current frame; `time` may
 * run ahead of it, so consecutive tweens do not accumulate rounding to frames.
 */
export class Thread {
  time = 0;
  fixed = 0;
  children: Thread[] = [];
  parent: Thread | null = null;
  canceled = false;
  paused = false;
  value: any = undefined;
  runner: ThreadGenerator;

  constructor(runner: ThreadGenerator) {
    this.runner = runner;
  }
  add(child: Thread) {
    child.parent = this;
    child.time = this.time;
    child.fixed = this.fixed;
    this.children.push(child);
  }
  advance(dt: number) {
    if (!this.paused) {
      this.time += dt;
      this.fixed += dt;
    }
    if (this.children.length > 0) this.children = this.children.filter(child => !child.canceled);
  }
  cancel() {
    this.canceled = true;
    this.parent = null;
    for (const child of this.children) child.cancel();
  }
  pause(value: boolean) {
    this.paused = value;
    for (const child of this.children) child.pause(value);
  }
}

export interface SceneContext {
  fps: number;
  frame: number;
  width: number;
  height: number;
  seed: number;
  /** Target times of the scene's `waitUntil` events, in seconds. */
  events: Map<string, number>;
  random?: Random;
  view: any;
}

let activeThread: Thread | null = null;
let activeScene: SceneContext | null = null;

export function withScene<T>(scene: SceneContext, callback: () => T): T {
  const previous = activeScene;
  activeScene = scene;
  try {
    return callback();
  } finally {
    activeScene = previous;
  }
}
export function useScene(): SceneContext {
  if (!activeScene) throw new Error('The scene is not available in the current context');
  return activeScene;
}
export function useThread(): Thread {
  if (!activeThread) throw new Error('The thread is not available in the current context');
  return activeThread;
}
export const useTime = () => ((clockRead = true), useThread().time);
export const usePlayback = () => {
  const { fps, frame } = useScene();
  clockRead = true;
  return {
    fps,
    frame,
    time: frame / fps,
    deltaTime: 1 / fps,
    framesToSeconds: (frames: number) => frames / fps,
    secondsToFrames: (seconds: number) => Math.ceil(seconds * fps),
  };
};
export const useDuration = (event: string): number => {
  const target = useScene().events.get(event);
  return target === undefined ? 0 : Math.max(0, target - useThread().time);
};

/** Runs a tree of generators; each `next()` is one frame. */
export function* threads(root: ThreadGenerator, dt: number): Generator<void, void, void> {
  let running = [new Thread(root)];
  while (running.length > 0) {
    const queue = running.slice();
    const alive: Thread[] = [];
    while (queue.length > 0) {
      const thread = queue.pop()!;
      if (thread.canceled) continue;
      if (thread.paused) {
        alive.push(thread);
        continue;
      }
      const input = thread.value;
      thread.value = undefined;
      const outer = activeThread;
      activeThread = thread;
      let result: IteratorResult<any, any>;
      try {
        result = thread.runner.next(input);
      } finally {
        activeThread = outer;
      }
      const value = result.value;
      if (result.done) {
        thread.cancel();
      } else if (value && typeof value.next === 'function') {
        const child = new Thread(value);
        thread.value = value;
        thread.add(child);
        queue.push(thread, child);
      } else if (value && typeof value.then === 'function') {
        throw new Error('Yielding a promise is not supported by the native renderer');
      } else if (value) {
        thread.value = value;
        queue.push(thread);
      } else {
        thread.advance(dt);
        alive.push(thread);
      }
    }
    // Children were taken from the end of the queue; keep that order.
    running = alive.reverse().filter(thread => !thread.canceled);
    if (running.length > 0) yield;
  }
}

function childThreads(tasks: ThreadGenerator[]): Thread[] {
  return useThread().children.filter(thread => tasks.includes(thread.runner));
}

export function* join(first: any, ...rest: any[]): ThreadGenerator {
  const waitForAll = typeof first !== 'boolean' || first;
  const tasks = typeof first === 'boolean' ? rest : [first, ...rest];
  const parent = useThread();
  const joined = childThreads(tasks);
  if (joined.length === 0) return;
  const start = parent.time;
  if (waitForAll) {
    while (joined.some(thread => !thread.canceled)) yield;
    parent.time = Math.max(start, ...joined.map(thread => thread.time));
  } else {
    while (!joined.some(thread => thread.canceled)) yield;
    parent.time = Math.max(start, Math.min(...joined.filter(thread => thread.canceled).map(thread => thread.time)));
  }
}
export function cancel(...tasks: ThreadGenerator[]): void {
  for (const thread of childThreads(tasks)) thread.cancel();
}

export function* all(...tasks: ThreadGenerator[]): ThreadGenerator {
  for (const task of tasks) yield task;
  if (tasks.length > 0) yield* join(true, ...tasks);
}
export function* any(...tasks: ThreadGenerator[]): ThreadGenerator {
  for (const task of tasks) yield task;
  if (tasks.length > 0) yield* join(false, ...tasks);
}
const isTask = (value: any): value is ThreadGenerator => !!value && typeof value.next === 'function';
export function* chain(...tasks: any[]): ThreadGenerator {
  for (const task of tasks) {
    if (isTask(task)) yield* task;
    else task();
  }
}
export function* delay(seconds: number, task: any): ThreadGenerator {
  yield* waitFor(seconds);
  if (isTask(task)) yield* task;
  else task();
}
export function* sequence(seconds: number, ...tasks: ThreadGenerator[]): ThreadGenerator {
  for (const task of tasks) {
    yield task;
    yield* waitFor(seconds);
  }
  if (tasks.length > 0) yield* join(true, ...tasks);
}
export function* loop(iterations: any, factory?: any): ThreadGenerator {
  if (typeof iterations !== 'number') {
    factory = iterations;
    iterations = Infinity;
  }
  for (let i = 0; i < iterations; i++) {
    const task = factory(i);
    if (task) yield* task;
    else yield;
  }
}
export function* loopFor(seconds: number, factory: (i: number) => any): ThreadGenerator {
  const thread = useThread();
  const step = 1 / useScene().fps;
  const target = thread.time + seconds;
  for (let i = 0; target - step > thread.fixed; i++) {
    const task = factory(i);
    if (task) yield* task;
    else yield;
  }
  thread.time = target;
}
export function* noop(): ThreadGenerator {}
export function run(first: any, second?: any): ThreadGenerator {
  return (second ?? first)();
}

export function* waitFor(seconds = 0, after?: ThreadGenerator): ThreadGenerator {
  const thread = useThread();
  const step = 1 / useScene().fps;
  const target = thread.time + seconds;
  // Stopping a frame early keeps the thread's time at or ahead of the frame's.
  while (target - step > thread.fixed) yield;
  thread.time = target;
  if (after) yield* after;
}
export function* waitUntil(event: string, after?: ThreadGenerator): ThreadGenerator {
  yield* waitFor(useDuration(event));
  if (after) yield* after;
}

export function* tween(
  seconds: number,
  onProgress: (value: number, time: number) => void,
  onEnd?: (value: number, time: number) => void,
): ThreadGenerator {
  const thread = useThread();
  const start = thread.time;
  const end = start + seconds;
  onProgress(0, 0);
  while (end > thread.fixed) {
    const time = thread.fixed - start;
    if (time > 0) onProgress(time / seconds, time);
    yield;
  }
  thread.time = end;
  onProgress(1, seconds);
  onEnd?.(1, seconds);
}

// ---- References ------------------------------------------------------------

export function createRef<T = any>(): any {
  let value: any;
  return (next?: T) => {
    if (next !== undefined) value = next;
    return value;
  };
}
export const makeRef = (object: any, key: any) => (value?: any) => {
  if (value !== undefined) object[key] = value;
  return object[key];
};
/** An array that can be used as a `ref`: each node assigned to it is appended. */
export function createRefArray<T = any>(): any {
  const items: T[] = [];
  const list = (...added: T[]) => {
    if (added.length > 0) items.push(...added.filter(item => item !== undefined));
    return items;
  };
  return new Proxy(list, {
    get(_, key) {
      const value = Reflect.get(items, key);
      return typeof value === 'function' ? value.bind(items) : value;
    },
    set: (_, key, value) => Reflect.set(items, key, value),
    has: (_, key) => Reflect.has(items, key),
  });
}
export function createRefMap(): any {
  const refs = new Map<string, any>();
  return new Proxy(() => undefined, {
    get(_, key: string) {
      if (key === 'mapRefs') return (fn: any) => [...refs.values()].map((ref, i) => fn(ref(), i));
      if (!refs.has(key)) refs.set(key, createRef());
      return refs.get(key);
    },
  });
}

// ---- Random ----------------------------------------------------------------

export class Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed | 0;
  }
  nextFloat(from = 0, to = 1): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from + (((t ^ (t >>> 14)) >>> 0) / 4294967296) * (to - from);
  }
  nextInt(from = 0, to = 4294967296): number {
    return Math.floor(this.nextFloat(Math.min(from, to), Math.max(from, to)));
  }
  floatArray(size: number, from = 0, to = 1) { return range(size).map(() => this.nextFloat(from, to)); }
  intArray(size: number, from?: number, to?: number) { return range(size).map(() => this.nextInt(from, to)); }
}
export function useRandom(seed?: number, fixed = true): Random {
  if (seed !== undefined) return new Random(seed);
  const scene = useScene();
  return fixed ? (scene.random ??= new Random(scene.seed)) : new Random(Math.floor(Math.random() * 4294967296));
}

// ---- Project ---------------------------------------------------------------

export interface Project {
  name?: string;
  scenes: any[];
  audio?: string;
}
export const makeProject = (settings: Project): Project => settings;
export const useLogger = () => console;
