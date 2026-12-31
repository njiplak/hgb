// Inline <svg>: turns shapes into a DLR1 draw list (docs/MOTION_CANVAS_CONTRACT.md section 2) in the
// coordinates of the view box. Group transforms are applied here, so the list is nearly flat.
import { cutDashes, ellipseArc, flattenPath, type Polyline, polylineLength } from "./svg-path";
import { color, inherited } from "./style";

const enum Tag { PushLayer = 1, PopLayer = 2, FillRect = 4, FillCircle = 9, StrokeCircle = 10, Path = 11, PushClip = 12, PopClip = 13 }
const HEADER = 20;

// ---- DLR1 writer -----------------------------------------------------------

let buffer = new ArrayBuffer(4096);
let view = new DataView(buffer);
let length = 0;
let commands = 0;

function command(tag: Tag, size: number): void {
  if (length + 1 + size > buffer.byteLength) {
    const grown = new ArrayBuffer(Math.max(buffer.byteLength * 2, length + 1 + size));
    new Uint8Array(grown).set(new Uint8Array(buffer, 0, length));
    buffer = grown;
    view = new DataView(buffer);
  }
  commands++;
  u8(tag);
}
function u8(value: number): void {
  view.setUint8(length++, value);
}
function u32(value: number): void {
  view.setUint32(length, value, true);
  length += 4;
}
function f32(value: number): void {
  // `|| 0` turns -0 and NaN into +0: equal pictures must have equal bytes.
  view.setFloat32(length, Math.fround(value) || 0, true);
  length += 4;
}
function f32s(...values: number[]): void {
  for (const value of values) f32(value);
}
const NO_SHADOW = 0;
function shadow(): void {
  f32s(0, 0, 0);
  u32(NO_SHADOW);
}

// ---- Transforms ------------------------------------------------------------

/** x' = a x + c y + e, y' = b x + d y + f */
type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

const bad = (name: string, value: unknown): never => {
  throw new Error(`Unsupported SVG ${name}: ${JSON.stringify(value) ?? String(value)}`);
};

const TRANSFORM = /[\s,]*([a-z]+)\s*\(([^()]*)\)[\s,]*/iy;
const ARGUMENT = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|deg|rad|turn|grad|%)?$/i;
const RADIANS: Record<string, number> = {
  deg: Math.PI / 180, rad: 1, turn: 2 * Math.PI, grad: Math.PI / 200,
};

// Both the attribute, translate(10 20), and the CSS property, translate(10px, 20px).
function parseTransform(text: any): Matrix {
  if (text === "none" || text === "") return IDENTITY;
  if (typeof text !== "string") return bad("transform", text);
  let result = IDENTITY;
  TRANSFORM.lastIndex = 0;
  let end = 0;
  for (let m = TRANSFORM.exec(text); m; m = TRANSFORM.exec(text)) {
    end = TRANSFORM.lastIndex;
    const name = m[1].toLowerCase();
    const isAngle = name === "rotate" || name.startsWith("skew");
    const v = m[2].trim().split(/[\s,]+/).map((part, i) => {
      const arg = ARGUMENT.exec(part);
      if (!arg) return bad("transform", text);
      const unit = arg[2]?.toLowerCase();
      if (isAngle && i === 0) return +arg[1] * (RADIANS[unit ?? "deg"] ?? bad("transform", text));
      if (unit === "%" && name.startsWith("scale")) return +arg[1] / 100;
      return unit === undefined || unit === "px" ? +arg[1] : bad("transform", text);
    });
    let n: Matrix;
    let arity = 1;
    switch (name) {
      case "translate": arity = 2; n = [1, 0, 0, 1, v[0], v[1] ?? 0]; break;
      case "translatex": n = [1, 0, 0, 1, v[0], 0]; break;
      case "translatey": n = [1, 0, 0, 1, 0, v[0]]; break;
      case "scale": arity = 2; n = [v[0], 0, 0, v[1] ?? v[0], 0, 0]; break;
      case "scalex": n = [v[0], 0, 0, 1, 0, 0]; break;
      case "scaley": n = [1, 0, 0, v[0], 0, 0]; break;
      case "rotate": {
        arity = 3;
        const cos = Math.cos(v[0]), sin = Math.sin(v[0]);
        const cx = v[1] ?? 0, cy = v[2] ?? 0;
        n = [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
        break;
      }
      case "skewx": n = [1, 0, Math.tan(v[0]), 1, 0, 0]; break;
      case "skewy": n = [1, Math.tan(v[0]), 0, 1, 0, 0]; break;
      case "matrix":
        arity = 6;
        if (v.length !== 6) bad("transform", text);
        n = v as Matrix;
        break;
      default: return bad("transform", text);
    }
    if (v.length > arity || (name === "rotate" && v.length === 2)) bad("transform", text);
    result = multiply(result, n);
  }
  return end === text.length ? result : bad("transform", text);
}

const ORIGINS: Record<string, string> = { left: "0%", top: "0%", center: "50%", right: "100%", bottom: "100%" };

function elementTransform(props: any): Matrix {
  if (props.transform === undefined || props.transform === null) return IDENTITY;
  const m = parseTransform(props.transform);
  const origin = props.transformOrigin;
  if (origin === undefined || origin === null) return m;
  const parts = String(origin).trim().split(/\s+/);
  if (parts.length > 2) bad("transformOrigin", origin);
  if (parts[0] === "top" || parts[0] === "bottom" || parts[1] === "left" || parts[1] === "right") parts.reverse();
  const [x, y] = [parts[0] ?? "center", parts[1] ?? "center"].map((part) => ORIGINS[part] ?? part);
  // Percentages are of the view box, but lengths count from the origin of the coordinates.
  const ox = coordinate("transformOrigin", x, root.width) + (x.endsWith("%") ? root.x : 0);
  const oy = coordinate("transformOrigin", y, root.height) + (y.endsWith("%") ? root.y : 0);
  return multiply(multiply([1, 0, 0, 1, ox, oy], m), [1, 0, 0, 1, -ox, -oy]);
}

// ---- Attributes ------------------------------------------------------------

type Paint = {
  fill: number;
  fillOpacity: number;
  evenOdd: boolean;
  stroke: number;
  strokeOpacity: number;
  strokeWidth: number;
  cap: number;
  join: number;
  dashes: number[];
  dashOffset: number;
};
const INITIAL: Paint = {
  fill: 0x000000ff, fillOpacity: 1, evenOdd: false, stroke: 0, strokeOpacity: 1, strokeWidth: 1,
  cap: 0, join: 0, dashes: [], dashOffset: 0,
};

/** The viewport in user units (0: unknown), and an upper bound of px per unit. */
let root = { x: 0, y: 0, width: 0, height: 0, scale: 1 };
let paint = INITIAL;
let matrix = IDENTITY;

const LENGTH = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)?$/i;

function coordinate(name: string, value: any, base: number): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "number" && value - value === 0) return value;
  const m = typeof value === "string" ? LENGTH.exec(value.trim()) : null;
  if (m === null) return bad(name, value);
  if (m[2] === "%" && base === 0) throw new Error(`SVG ${name}="${value}" needs a viewBox, or a size in px on the <svg>`);
  return m[2] === "%" ? (+m[1] * base) / 100 : +m[1];
}
const across = (name: string, value: any): number => coordinate(name, value, root.width);
const down = (name: string, value: any): number => coordinate(name, value, root.height);
const diagonal = (): number => Math.sqrt((root.width * root.width + root.height * root.height) / 2);

function fraction(name: string, value: any): number {
  const n = typeof value === "string" && value.endsWith("%") ? +value.slice(0, -1) / 100 : +value;
  return n === n ? Math.min(1, Math.max(0, n)) : bad(name, value);
}

function paintColor(name: string, value: any): number {
  if (value === "none") return 0;
  if (typeof value === "string" && /^\s*url\(/.test(value)) {
    throw new Error(`Gradients and patterns are not supported in <svg>: ${name}=${JSON.stringify(value)}`);
  }
  return color(name, value);
}

function dashArray(value: any): number[] {
  if (value === "none" || value === "") return [];
  const parts = typeof value === "number" ? [value] : Array.isArray(value) ? value : String(value).trim().split(/[\s,]+/);
  const dashes = parts.map((part) => coordinate("strokeDasharray", part, diagonal()));
  if (dashes.some((n) => n < 0)) bad("strokeDasharray", value);
  if (!dashes.some((n) => n > 0)) return [];
  return dashes.length % 2 === 1 ? [...dashes, ...dashes] : dashes;
}

const PAINTS: Record<string, (p: Paint, value: any) => void> = {
  fill: (p, v) => { p.fill = paintColor("fill", v); },
  fillOpacity: (p, v) => { p.fillOpacity = fraction("fillOpacity", v); },
  fillRule: (p, v) => { p.evenOdd = v === "evenodd" || (v !== "nonzero" && bad("fillRule", v)); },
  stroke: (p, v) => { p.stroke = paintColor("stroke", v); },
  strokeOpacity: (p, v) => { p.strokeOpacity = fraction("strokeOpacity", v); },
  strokeWidth: (p, v) => {
    p.strokeWidth = coordinate("strokeWidth", v, diagonal());
    if (p.strokeWidth < 0) bad("strokeWidth", v);
  },
  strokeLinecap: (p, v) => { p.cap = { butt: 0, round: 1, square: 2 }[v as string] ?? bad("strokeLinecap", v); },
  strokeLinejoin: (p, v) => { p.join = { miter: 0, round: 1, bevel: 2 }[v as string] ?? bad("strokeLinejoin", v); },
  strokeDasharray: (p, v) => { p.dashes = dashArray(v); },
  strokeDashoffset: (p, v) => { p.dashOffset = coordinate("strokeDashoffset", v, diagonal()); },
};

/** CSS properties of an <svg> element that belong to its shapes rather than to its box. */
export const isPaintProperty = (name: string): boolean => Object.hasOwn(PAINTS, name);

function inherit(parent: Paint, props: any): Paint {
  let own = parent;
  for (const name in PAINTS) {
    const value = props[name];
    if (value === undefined || value === null || value === "inherit") continue;
    if (own === parent) own = { ...parent };
    PAINTS[name](own, value);
  }
  return own;
}

const REFUSED = [
  "className", "clipPath", "mask", "filter", "markerStart", "markerMid", "markerEnd", "vectorEffect", "transformBox",
  "dangerouslySetInnerHTML",
];

// ---- Shapes ----------------------------------------------------------------

const fade = (rgba: number, alpha: number): number => rgba - (rgba & 255) + Math.round((rgba & 255) * alpha);
const visible = (rgba: number): boolean => (rgba & 255) !== 0;

function pushLayer(opacity: number, m: Matrix | null): void {
  command(Tag.PushLayer, 37);
  f32(opacity);
  u8(m === null ? 0 : 1);
  const [a, b, c, d, e, f] = m ?? IDENTITY;
  f32s(0, 0, a, c, b, d, e, f);
}
function popLayer(): void {
  command(Tag.PopLayer, 0);
}

/** How much a transform enlarges lengths, on average. */
const scaleOf = ([a, b, c, d]: Matrix): number => Math.sqrt(Math.abs(a * d - b * c));
/** px per user unit to flatten curves for, rounded up so that animated scales reuse cached curves. */
function detail(): number {
  const [a, b, c, d] = matrix;
  const scale = root.scale * Math.max(Math.hypot(a, b), Math.hypot(c, d));
  return 2 ** Math.ceil(Math.log2(Math.min(4096, Math.max(1 / 64, scale))));
}
/** Whether circles stay circles, so that strokes keep one width. */
function isSimilarity([a, b, c, d]: Matrix): boolean {
  const size = a * a + b * b + c * c + d * d;
  return Math.abs(a * c + b * d) <= 1e-6 * size && Math.abs(a * a + b * b - c * c - d * d) <= 1e-6 * size;
}

type Look = { fill: number; stroke: number; width: number; dashes: number[]; offset: number };

/**
 * Runs `draw` with resolved colors. Fill and stroke of a see-through element are blended as one, and
 * a stroke that the transform would distort is drawn in a layer that does the transforming.
 */
function withLook(props: any, opacity: number, draw: (look: Look) => void): void {
  let fill = fade(paint.fill, paint.fillOpacity);
  let stroke = paint.strokeWidth > 0 ? fade(paint.stroke, paint.strokeOpacity) : 0;
  const grouped = opacity < 1 && visible(fill) && visible(stroke);
  if (!grouped) {
    fill = fade(fill, opacity);
    stroke = fade(stroke, opacity);
  }
  if (!visible(fill)) fill = 0;
  if (!visible(stroke)) stroke = 0;
  if (fill === 0 && stroke === 0) return;
  const saved = matrix;
  const distorted = stroke !== 0 && !isSimilarity(matrix);
  let layer: Matrix | null = null;
  if (distorted) {
    // Layers are painted before they are transformed, so shapes go in at their largest size.
    const [a, b, c, d, e, f] = matrix;
    const size = Math.max(Math.hypot(a, b), Math.hypot(c, d));
    layer = [a / size, b / size, c / size, d / size, e, f];
    matrix = [size, 0, 0, size, 0, 0];
  }
  if (grouped || distorted) pushLayer(grouped ? opacity : 1, layer);
  const scale = scaleOf(matrix);
  draw({
    fill, stroke, width: stroke === 0 ? 0 : paint.strokeWidth * scale,
    dashes: stroke === 0 ? [] : paint.dashes, offset: paint.dashOffset,
  });
  matrix = saved;
  if (grouped || distorted) popLayer();
}

function writePath(points: number[], closed: boolean, fill: number, stroke: number, width: number, dashes: number[]): void {
  command(Tag.Path, 40 + 4 * dashes.length + 4 * points.length);
  u8(closed ? 1 : 0);
  u8(paint.cap);
  u8(paint.join);
  u8(dashes.length);
  u32(fill);
  u32(stroke);
  f32(width);
  f32(0); // arrows
  shadow();
  u32(points.length / 2);
  const scale = scaleOf(matrix);
  for (const dash of dashes) f32(dash * scale);
  const [a, b, c, d, e, f] = matrix;
  for (let i = 0; i < points.length; i += 2) {
    const x = points[i], y = points[i + 1];
    f32(a * x + c * y + e);
    f32(b * x + d * y + f);
  }
}

function signedArea(p: number[]): number {
  let sum = 0;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) sum += p[j] * p[i + 1] - p[i] * p[j + 1];
  return sum;
}
function contains(p: number[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
    if (p[i + 1] > y !== p[j + 1] > y && x < ((p[j] - p[i]) * (y - p[i + 1])) / (p[j + 1] - p[i + 1]) + p[i]) {
      inside = !inside;
    }
  }
  return inside;
}

/** Turns outlines so that filling by winding number leaves the holes of the even-odd rule. */
function alternate(outlines: number[][]): number[][] {
  return outlines.map((p, i) => {
    let depth = 0;
    // The middle of an edge, because outlines often share corners.
    const x = (p[0] + p[2]) / 2, y = (p[1] + p[3]) / 2;
    outlines.forEach((q, j) => {
      if (i !== j && contains(q, x, y)) depth++;
    });
    if (signedArea(p) > 0 === (depth % 2 === 0)) return p;
    const turned: number[] = [];
    for (let k = p.length - 2; k >= 0; k -= 2) turned.push(p[k], p[k + 1]);
    return turned;
  });
}

/**
 * One outline that fills like all of them together. A path command holds a single line, so the
 * outlines are joined by bridges, each run along both ways: they enclose nothing.
 */
function join(outlines: number[][]): number[] {
  const [x, y] = outlines[0];
  const out: number[] = [];
  for (const p of outlines) {
    for (const value of p) out.push(value);
    out.push(p[0], p[1], x, y);
  }
  return out;
}

function drawLines(lines: Polyline[], props: any, opacity: number): void {
  lines = lines.filter(({ points }) => points.length >= 4);
  if (lines.length === 0) return;
  withLook(props, opacity, ({ fill, stroke, width, dashes, offset }) => {
    if (props.pathLength !== undefined && dashes.length > 0) {
      const unit = lines.reduce((sum, line) => sum + polylineLength(line), 0) / +props.pathLength;
      if (!(unit > 0) || unit === Infinity) bad("pathLength", props.pathLength);
      dashes = dashes.map((n) => n * unit);
      offset *= unit;
    }
    const cut = dashes.length > 0 && (offset !== 0 || dashes.length > 254);
    if (lines.length === 1 && !cut) {
      return writePath(lines[0].points, lines[0].closed, fill, stroke, width, dashes);
    }
    if (fill !== 0) {
      const outlines = lines.map(({ points }) => points);
      const filled = outlines.length === 1 ? outlines[0] : join(paint.evenOdd ? alternate(outlines) : outlines);
      writePath(filled, true, fill, 0, 0, []);
    }
    if (stroke === 0) return;
    for (const line of lines) {
      if (!cut) writePath(line.points, line.closed, 0, stroke, width, dashes);
      else for (const dash of cutDashes(line, dashes, offset)) writePath(dash.points, false, 0, stroke, width, []);
    }
  });
}

function drawEllipse(cx: number, cy: number, rx: number, ry: number, props: any, opacity: number): void {
  if (!(rx > 0 && ry > 0)) return;
  const [a, b, c, d, e, f] = matrix;
  const upright = b === 0 && c === 0 && a > 0 && d > 0;
  const similar = isSimilarity(matrix);
  const hasStroke = visible(paint.stroke) && paint.strokeWidth > 0;
  const dashed = hasStroke && paint.dashes.length > 0;
  // Upright ellipses, and circles however they are turned, have commands of their own.
  if (dashed || !(upright ? similar || !hasStroke : rx === ry && similar)) {
    const points = [cx + rx, cy];
    ellipseArc(points, cx, cy, rx, ry, 0, 2 * Math.PI, detail());
    points.length -= 2;
    return drawLines([{ points, closed: true }], props, opacity);
  }
  withLook(props, opacity, ({ fill, stroke, width }) => {
    const size = scaleOf(matrix);
    const shape = [
      a * cx + c * cy + e, b * cx + d * cy + f, rx * (upright ? a : size), ry * (upright ? d : size), 0, 360,
    ];
    if (fill !== 0) {
      command(Tag.FillCircle, 45);
      f32s(...shape);
      u8(1);
      u32(fill);
      shadow();
    }
    if (stroke !== 0) {
      command(Tag.StrokeCircle, 51);
      f32s(...shape);
      u8(1);
      u8(paint.cap);
      f32(width);
      u32(stroke);
      shadow();
      u8(0);
    }
  });
}

function drawRect(props: any, opacity: number): void {
  const x = across("x", props.x), y = down("y", props.y);
  const w = across("width", props.width), h = down("height", props.height);
  if (!(w > 0 && h > 0)) return;
  const given = (value: any) => value !== undefined && value !== null && value !== "auto";
  const rx = Math.min(w / 2, Math.max(0, given(props.rx) ? across("rx", props.rx) : down("ry", props.ry ?? 0)));
  const ry = Math.min(h / 2, Math.max(0, given(props.ry) ? down("ry", props.ry) : across("rx", props.rx ?? 0)));
  const [a, b, c, d, e, f] = matrix;
  const round = rx > 0 && ry > 0;
  const hasStroke = visible(paint.stroke) && paint.strokeWidth > 0;
  if (!hasStroke && b === 0 && c === 0 && a > 0 && d > 0 && (!round || Math.abs(rx * a - ry * d) < 1e-6)) {
    return withLook(props, opacity, ({ fill }) => {
      command(Tag.FillRect, 24);
      f32s(a * x + e, d * y + f, a * w, d * h, round ? rx * a : 0);
      u32(fill);
    });
  }
  let points = [x, y, x + w, y, x + w, y + h, x, y + h];
  if (round) {
    const scale = detail(), quarter = Math.PI / 2;
    points = [x + rx, y, x + w - rx, y];
    ellipseArc(points, x + w - rx, y + ry, rx, ry, -quarter, quarter, scale);
    points.push(x + w, y + h - ry);
    ellipseArc(points, x + w - rx, y + h - ry, rx, ry, 0, quarter, scale);
    points.push(x + rx, y + h);
    ellipseArc(points, x + rx, y + h - ry, rx, ry, quarter, quarter, scale);
    points.push(x, y + ry);
    ellipseArc(points, x + rx, y + ry, rx, ry, 2 * quarter, quarter, scale);
    points.length -= 2;
  }
  drawLines([{ points, closed: true }], props, opacity);
}

function pointList(value: any): number[] {
  const parts = Array.isArray(value) ? value.flat().map(Number) : String(value ?? "").trim().split(/[\s,]+/).map(Number);
  if (parts.length === 1) return [];
  if (parts.some((n) => n - n !== 0)) bad("points", value);
  return parts.length % 2 === 1 ? parts.slice(0, -1) : parts;
}

const IGNORED = new Set(["title", "desc", "metadata", "defs"]);

/** Draws an element inside <svg>; `walk` visits children. */
export function drawElement(tag: string, given: any, walk: (children: any) => void): void {
  // Gradients in <defs> do nothing by themselves; using one is what fails.
  if (IGNORED.has(tag)) return;
  const props = given.style ? { ...given, ...given.style } : given;
  for (const name of REFUSED) {
    const value = props[name];
    if (value !== undefined && value !== null && value !== "none" && value !== "") {
      throw new Error(`${name} is not supported on <${tag}> inside <svg>`);
    }
  }
  if (props.display === "none" || props.visibility === "hidden") return;
  const opacity = props.opacity === undefined || props.opacity === null ? 1 : fraction("opacity", props.opacity);
  const savedPaint = paint, savedMatrix = matrix, savedColor = inherited.color;
  if (props.color !== undefined && props.color !== null) inherited.color = color("color", props.color);
  paint = inherit(paint, props);
  matrix = multiply(matrix, elementTransform(props));
  const drawable = opacity > 0 && matrix.every((n) => n - n === 0) && scaleOf(matrix) > 1e-9;

  if (tag === "g") {
    if (drawable) {
      const start = length, count = commands;
      if (opacity < 1) pushLayer(opacity, null);
      const content = length;
      walk(props.children);
      if (opacity < 1) {
        if (length > content) popLayer();
        else [length, commands] = [start, count];
      }
    }
  } else if (!SHAPES.has(tag)) {
    throw new Error(`Unsupported element <${tag}> inside <svg>`);
  } else if (drawable) {
    switch (tag) {
      case "path":
        if (props.d) drawLines(flattenPath(String(props.d), detail()), props, opacity);
        break;
      case "rect":
        drawRect(props, opacity);
        break;
      case "circle": {
        const r = coordinate("r", props.r, diagonal());
        drawEllipse(across("cx", props.cx), down("cy", props.cy), r, r, props, opacity);
        break;
      }
      case "ellipse": {
        const rx = across("rx", props.rx ?? props.ry), ry = down("ry", props.ry ?? props.rx);
        drawEllipse(across("cx", props.cx), down("cy", props.cy), rx, ry, props, opacity);
        break;
      }
      case "line":
        paint = { ...paint, fill: 0 };
        drawLines([{
          points: [across("x1", props.x1), down("y1", props.y1), across("x2", props.x2), down("y2", props.y2)],
          closed: false,
        }], props, opacity);
        break;
      default:
        drawLines([{ points: pointList(props.points), closed: tag === "polygon" }], props, opacity);
    }
  }
  paint = savedPaint;
  matrix = savedMatrix;
  inherited.color = savedColor;
}

const SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);

/** `viewBox` as numbers, or null without one. */
export function parseViewBox(value: any): number[] | null {
  if (value === undefined || value === null) return null;
  const box = String(value).trim().split(/[\s,]+/).map(Number);
  if (box.length !== 4 || box.some((n) => n - n !== 0) || !(box[2] > 0 && box[3] > 0)) bad("viewBox", value);
  return box;
}

/**
 * Draws the content of an <svg> element and gives its DLR1 bytes, valid until the next call.
 * `width` and `height` are the size of its box in px, 0 when only layout will tell.
 *
 * With `clip`, the first command is a PushClipRect of the view box, which layout widens to the box.
 */
export function drawSvg(
  props: any, box: number[] | null, width: number, height: number, canvas: number, clip: boolean,
  walk: (children: any) => void,
): Uint8Array {
  const [x, y, w, h] = box ?? [0, 0, width, height];
  // Without a known size, no icon is larger than the canvas.
  const scale = box === null ? 1 : Math.max(...(width || height ? [width / w, height / h] : [canvas / w, canvas / h]));
  root = { x, y, width: w, height: h, scale };
  paint = inherit(INITIAL, props);
  matrix = IDENTITY;
  length = HEADER;
  commands = 0;
  if (clip) {
    command(Tag.PushClip, 20);
    f32s(x, y, w, h, 0);
  }
  walk(props.children);
  if (clip) command(Tag.PopClip, 0);
  const end = length;
  length = 0;
  for (const c of [0x44, 0x4c, 0x52, 0x31, 1, 0, 0, 0]) u8(c); // "DLR1", version 1, no flags
  u32(Math.max(1, Math.ceil(w)));
  u32(Math.max(1, Math.ceil(h)));
  u32(commands);
  return new Uint8Array(buffer, 0, end);
}
