// SVG path data and polylines. A polyline is a flat [x0, y0, x1, y1, ...] array.

export interface Polyline {
  points: number[];
  closed: boolean;
}

const ARITY: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
const TAU = Math.PI * 2;

/** Splits path data into commands. Arc flags may be written without separators (`a1 1 0 01 5 5`). */
function* commands(data: string): Generator<[string, number[]]> {
  const chunks = data.match(/[a-z][^a-df-z]*/gi) ?? [];
  for (const chunk of chunks) {
    const letter = chunk[0];
    const arity = ARITY[letter.toUpperCase()];
    if (arity === undefined) throw new Error(`Unknown path command "${letter}"`);
    let body = chunk.slice(1);
    const args: number[] = [];
    while ((body = body.replace(/^[\s,]+/, '')) !== '') {
      const isFlag = arity === 7 && (args.length % 7 === 3 || args.length % 7 === 4);
      const match = isFlag ? /^[01]/.exec(body) : /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(body);
      if (!match) throw new Error(`Bad path data near "${body.slice(0, 16)}"`);
      args.push(Number(match[0]));
      body = body.slice(match[0].length);
    }
    if (arity === 0) {
      yield [letter, args];
      continue;
    }
    if (args.length === 0 || args.length % arity !== 0) throw new Error(`Path command "${letter}" has ${args.length} numbers`);
    for (let i = 0; i < args.length; i += arity) {
      // Extra pairs after a move are lines.
      const name = i > 0 && letter === 'M' ? 'L' : i > 0 && letter === 'm' ? 'l' : letter;
      yield [name, args.slice(i, i + arity)];
    }
  }
}

/** Segments for a curve whose control polygon is `length` long. */
const steps = (length: number) => Math.min(192, Math.max(8, Math.ceil(Math.sqrt(length) * 3)));

function arcTo(out: number[], x0: number, y0: number, args: number[], x: number, y: number): void {
  let rx = Math.abs(args[0]);
  let ry = Math.abs(args[1]);
  if (rx === 0 || ry === 0 || (x0 === x && y0 === y)) {
    out.push(x, y);
    return;
  }
  // Endpoint to center conversion, SVG 1.1 appendix F.6.
  const phi = (args[2] * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x0 - x) / 2;
  const dy = (y0 - y) / 2;
  const px = cos * dx + sin * dy;
  const py = -sin * dx + cos * dy;
  const size = (px * px) / (rx * rx) + (py * py) / (ry * ry);
  if (size > 1) {
    rx *= Math.sqrt(size);
    ry *= Math.sqrt(size);
  }
  const den = rx * rx * py * py + ry * ry * px * px;
  const k = (args[3] === args[4] ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den));
  const cxp = (k * rx * py) / ry;
  const cyp = (-k * ry * px) / rx;
  const cx = cos * cxp - sin * cyp + (x0 + x) / 2;
  const cy = sin * cxp + cos * cyp + (y0 + y) / 2;
  const from = Math.atan2((py - cyp) / ry, (px - cxp) / rx);
  let sweep = Math.atan2((-py - cyp) / ry, (-px - cxp) / rx) - from;
  if (args[4] && sweep < 0) sweep += TAU;
  if (!args[4] && sweep > 0) sweep -= TAU;
  const n = steps(Math.abs(sweep) * Math.max(rx, ry));
  for (let i = 1; i < n; i++) {
    const t = from + (sweep * i) / n;
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    out.push(cx + cos * ex - sin * ey, cy + sin * ex + cos * ey);
  }
  out.push(x, y);
}

function cubicTo(out: number[], x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x: number, y: number): void {
  const n = steps(Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x - x2, y - y2));
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const s = 1 - t;
    const a = s * s * s;
    const b = 3 * s * s * t;
    const c = 3 * s * t * t;
    const d = t * t * t;
    out.push(a * x0 + b * x1 + c * x2 + d * x, a * y0 + b * y1 + c * y2 + d * y);
  }
  out.push(x, y);
}

const cache = new Map<string, Polyline[]>();

/** Flattens SVG path data. Results are cached and must not be modified. */
export function flattenPath(data: string): Polyline[] {
  const known = cache.get(data);
  if (known) return known;
  const result: Polyline[] = [];
  let current: Polyline | null = null;
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  // Second control point of the previous curve, for the S and T shorthands.
  let controlX = 0;
  let controlY = 0;
  let previous = '';
  const open = () => {
    if (!current) result.push((current = { points: [x, y], closed: false }));
    return current.points;
  };
  for (const [name, args] of commands(data)) {
    const kind = name.toUpperCase();
    const relative = name !== kind;
    if (kind === 'Z') {
      if (current) current.closed = true;
      current = null;
      x = startX;
      y = startY;
      previous = kind;
      continue;
    }
    const ox = relative ? x : 0;
    const oy = relative ? y : 0;
    const n = args.length;
    const endX = kind === 'H' ? ox + args[0] : kind === 'V' ? x : ox + args[n - 2];
    const endY = kind === 'V' ? oy + args[0] : kind === 'H' ? y : oy + args[n - 1];
    if (kind === 'M') {
      current = null;
      startX = endX;
      startY = endY;
    } else if (kind === 'A') {
      arcTo(open(), x, y, args, endX, endY);
    } else if (kind === 'C' || kind === 'S') {
      const smooth = previous === 'C' || previous === 'S';
      const x1 = kind === 'C' ? ox + args[0] : smooth ? 2 * x - controlX : x;
      const y1 = kind === 'C' ? oy + args[1] : smooth ? 2 * y - controlY : y;
      controlX = ox + args[n - 4];
      controlY = oy + args[n - 3];
      cubicTo(open(), x, y, x1, y1, controlX, controlY, endX, endY);
    } else if (kind === 'Q' || kind === 'T') {
      const smooth = previous === 'Q' || previous === 'T';
      controlX = kind === 'Q' ? ox + args[0] : smooth ? 2 * x - controlX : x;
      controlY = kind === 'Q' ? oy + args[1] : smooth ? 2 * y - controlY : y;
      cubicTo(
        open(), x, y,
        x + (2 / 3) * (controlX - x), y + (2 / 3) * (controlY - y),
        endX + (2 / 3) * (controlX - endX), endY + (2 / 3) * (controlY - endY),
        endX, endY,
      );
    } else {
      open().push(endX, endY);
    }
    x = endX;
    y = endY;
    previous = kind;
  }
  if (cache.size >= 1024) cache.clear();
  cache.set(data, result);
  return result;
}

export function polylineLength(points: number[], closed: boolean): number {
  let length = 0;
  const n = points.length;
  for (let i = 2; i < n; i += 2) length += Math.hypot(points[i] - points[i - 2], points[i + 1] - points[i - 1]);
  if (closed && n > 2) length += Math.hypot(points[0] - points[n - 2], points[1] - points[n - 1]);
  return length;
}

/** The part of a polyline between two distances along it. Empty when nothing is left. */
export function trimPolyline(points: number[], closed: boolean, from: number, to: number): number[] {
  const out: number[] = [];
  const n = points.length;
  const count = n / 2 - (closed ? 0 : 1);
  let travelled = 0;
  for (let i = 0; i < count; i++) {
    const x0 = points[2 * i];
    const y0 = points[2 * i + 1];
    const x1 = points[(2 * i + 2) % n];
    const y1 = points[(2 * i + 3) % n];
    const length = Math.hypot(x1 - x0, y1 - y0);
    const next = travelled + length;
    if (length > 0 && next > from) {
      if (out.length === 0) {
        const t = Math.max(0, (from - travelled) / length);
        out.push(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
      }
      if (next >= to) {
        const t = (to - travelled) / length;
        out.push(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
        return out;
      }
      out.push(x1, y1);
    }
    travelled = next;
  }
  return out;
}

/** Outline of a rounded rectangle, clockwise from the top-left corner's end. */
export function roundedRect(x: number, y: number, w: number, h: number, radius: number): number[] {
  if (radius <= 0) return [x, y, x + w, y, x + w, y + h, x, y + h];
  const out: number[] = [];
  const n = Math.max(4, Math.min(32, Math.ceil(Math.sqrt(radius) * 2.5)));
  const corner = (cx: number, cy: number, from: number) => {
    for (let i = 0; i <= n; i++) {
      const t = from + (Math.PI / 2) * (i / n);
      out.push(cx + radius * Math.cos(t), cy + radius * Math.sin(t));
    }
  };
  corner(x + w - radius, y + radius, -Math.PI / 2);
  corner(x + w - radius, y + h - radius, 0);
  corner(x + radius, y + h - radius, Math.PI / 2);
  corner(x + radius, y + radius, Math.PI);
  // Start on the top edge, where a canvas rounded rectangle starts dashing.
  out.unshift(...out.splice(out.length - 2, 2));
  return out;
}
