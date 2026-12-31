// SVG path data flattened to polylines. A polyline is a flat [x0, y0, x1, y1, ...] array.

export type Polyline = { points: number[]; closed: boolean };

const ARITY: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
const NUMBER = /[\s,]*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/iy;
const FLAG = /[\s,]*([01])/y; // may be written without separators: a1 1 0 01 5 5
const COMMAND = /[\s,]*([a-z])/iy;
const END = /[\s,]*$/y;

/** Chords for a curve of about `length` px; they stay within a few hundredths of a pixel of it. */
const steps = (length: number): number => Math.min(256, Math.max(4, Math.ceil(Math.sqrt(length) * 3)));

function cubic(out: number[], x0: number, y0: number, c: number[], scale: number): void {
  const [x1, y1, x2, y2, x, y] = c;
  const n = steps(scale * (Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x - x2, y - y2)));
  for (let i = 1; i < n; i++) {
    const t = i / n, s = 1 - t;
    const a = s * s * s, b = 3 * s * s * t, d = 3 * s * t * t, e = t * t * t;
    out.push(a * x0 + b * x1 + d * x2 + e * x, a * y0 + b * y1 + d * y2 + e * y);
  }
  out.push(x, y);
}

/** Appends the part of an ellipse after `from`, `sweep` radians long, clockwise on screen when positive. */
export function ellipseArc(
  out: number[], cx: number, cy: number, rx: number, ry: number, from: number, sweep: number, scale: number,
  cos = 1, sin = 0,
): void {
  const n = steps(Math.abs(sweep) * Math.max(rx, ry) * scale);
  for (let i = 1; i <= n; i++) {
    const t = from + (sweep * i) / n;
    const x = rx * Math.cos(t), y = ry * Math.sin(t);
    out.push(cx + cos * x - sin * y, cy + sin * x + cos * y);
  }
}

function arc(out: number[], x0: number, y0: number, a: number[], x: number, y: number, scale: number): void {
  let rx = Math.abs(a[0]), ry = Math.abs(a[1]);
  if (x0 === x && y0 === y) return;
  if (rx > 0 && ry > 0) {
    // Endpoint to center conversion, SVG 1.1 appendix F.6.
    const phi = (a[2] * Math.PI) / 180;
    const cos = Math.cos(phi), sin = Math.sin(phi);
    const dx = (x0 - x) / 2, dy = (y0 - y) / 2;
    const px = cos * dx + sin * dy, py = cos * dy - sin * dx;
    const size = (px * px) / (rx * rx) + (py * py) / (ry * ry);
    if (size > 1) {
      rx *= Math.sqrt(size);
      ry *= Math.sqrt(size);
    }
    const den = rx * rx * py * py + ry * ry * px * px;
    const k = (a[3] === a[4] ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den));
    const cxp = (k * rx * py) / ry, cyp = (-k * ry * px) / rx;
    const from = Math.atan2((py - cyp) / ry, (px - cxp) / rx);
    let sweep = Math.atan2((-py - cyp) / ry, (-px - cxp) / rx) - from;
    if (a[4] && sweep < 0) sweep += 2 * Math.PI;
    if (!a[4] && sweep > 0) sweep -= 2 * Math.PI;
    const cx = cos * cxp - sin * cyp + (x0 + x) / 2, cy = sin * cxp + cos * cyp + (y0 + y) / 2;
    ellipseArc(out, cx, cy, rx, ry, from, sweep, scale, cos, sin);
    out.length -= 2; // the exact end follows
  }
  out.push(x, y);
}

function flatten(data: string, scale: number): Polyline[] {
  const result: Polyline[] = [];
  let current: Polyline | null = null;
  let x = 0, y = 0, startX = 0, startY = 0;
  // Second control point of the previous curve, for the S and T shorthands.
  let controlX = 0, controlY = 0;
  let previous = "";
  let at = 0;
  const read = (pattern: RegExp): string | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(data);
    if (match === null) return null;
    at = pattern.lastIndex;
    return match[1] ?? "";
  };
  const bad = (): never => {
    throw new Error(`Bad SVG path data at "${data.slice(at, at + 24)}"`);
  };
  const open = (): number[] => {
    if (current === null) result.push((current = { points: [x, y], closed: false }));
    return current.points;
  };
  while (read(END) === null) {
    let letter = read(COMMAND) ?? bad();
    let kind = letter.toUpperCase();
    const arity = ARITY[kind];
    if (arity === undefined || (previous === "" && kind !== "M")) bad();
    if (kind === "Z") {
      if (current !== null) (current as Polyline).closed = true;
      current = null;
      x = startX;
      y = startY;
      previous = kind;
      continue;
    }
    for (let first = true; ; first = false) {
      const args: number[] = [];
      for (let i = 0; i < arity; i++) {
        const text = read(kind === "A" && (i === 3 || i === 4) ? FLAG : NUMBER);
        if (text === null) {
          if (i === 0 && !first) break;
          bad();
        }
        args.push(+text!);
      }
      if (args.length === 0) break;
      // Further pairs after a move are lines.
      if (!first && kind === "M") {
        kind = "L";
        letter = letter === "M" ? "L" : "l";
      }
      const relative = letter !== kind;
      const ox = relative ? x : 0, oy = relative ? y : 0;
      const n = args.length;
      const endX = kind === "V" ? x : ox + args[kind === "H" ? 0 : n - 2];
      const endY = kind === "H" ? y : oy + args[n - 1];
      if (kind === "M") {
        current = null;
        startX = endX;
        startY = endY;
      } else if (kind === "A") {
        arc(open(), x, y, args, endX, endY, scale);
      } else if (kind === "C" || kind === "S") {
        const smooth = previous === "C" || previous === "S";
        const x1 = kind === "C" ? ox + args[0] : smooth ? 2 * x - controlX : x;
        const y1 = kind === "C" ? oy + args[1] : smooth ? 2 * y - controlY : y;
        controlX = ox + args[n - 4];
        controlY = oy + args[n - 3];
        cubic(open(), x, y, [x1, y1, controlX, controlY, endX, endY], scale);
      } else if (kind === "Q" || kind === "T") {
        const smooth = previous === "Q" || previous === "T";
        controlX = kind === "Q" ? ox + args[0] : smooth ? 2 * x - controlX : x;
        controlY = kind === "Q" ? oy + args[1] : smooth ? 2 * y - controlY : y;
        cubic(open(), x, y, [
          x + (2 / 3) * (controlX - x), y + (2 / 3) * (controlY - y),
          endX + (2 / 3) * (controlX - endX), endY + (2 / 3) * (controlY - endY), endX, endY,
        ], scale);
      } else {
        open().push(endX, endY);
      }
      x = endX;
      y = endY;
      previous = kind;
    }
  }
  return result;
}

const cache = new Map<string, Polyline[]>();

/** Flattens path data for drawing at `scale` px per unit. Results are cached and must not be modified. */
export function flattenPath(data: string, scale: number): Polyline[] {
  const key = `${scale} ${data}`;
  let lines = cache.get(key);
  if (lines === undefined) {
    lines = flatten(data, scale);
    if (cache.size >= 1024) cache.clear();
    cache.set(key, lines);
  }
  return lines;
}

export function polylineLength({ points, closed }: Polyline): number {
  const n = points.length;
  let length = 0;
  for (let i = 2; i < n; i += 2) length += Math.hypot(points[i] - points[i - 2], points[i + 1] - points[i - 1]);
  if (closed) length += Math.hypot(points[0] - points[n - 2], points[1] - points[n - 1]);
  return length;
}

/** The dashes of a line as separate open lines, for patterns that DLR1 cannot express. */
export function cutDashes(line: Polyline, dashes: number[], offset: number): Polyline[] {
  const period = dashes.reduce((sum, d) => sum + d, 0);
  const points = line.closed ? [...line.points, line.points[0], line.points[1]] : line.points;
  let left = ((offset % period) + period) % period;
  let index = 0;
  while (left >= dashes[index]) {
    left -= dashes[index];
    index = (index + 1) % dashes.length;
  }
  left = dashes[index] - left; // until the next switch
  const out: Polyline[] = [];
  let current: number[] | null = index % 2 === 0 ? [points[0], points[1]] : null;
  const finish = () => {
    if (current !== null && current.length >= 4) out.push({ points: current, closed: false });
    current = null;
  };
  for (let i = 2; i < points.length; i += 2) {
    const x0 = points[i - 2], y0 = points[i - 1];
    const dx = points[i] - x0, dy = points[i + 1] - y0;
    const length = Math.hypot(dx, dy);
    let done = 0;
    while (length - done > left) {
      done += left;
      const x = x0 + (dx * done) / length, y = y0 + (dy * done) / length;
      if (current !== null) {
        current.push(x, y);
        finish();
      } else {
        current = [x, y];
      }
      index = (index + 1) % dashes.length;
      left = dashes[index];
      if (out.length > 10000) throw new Error("strokeDasharray has too many dashes");
    }
    left -= length - done;
    if (current !== null && length > done) current.push(points[i], points[i + 1]);
  }
  finish();
  return out;
}
