// Resolves inline CSS into the numeric slots that csrc/qjs_bridge.c serializes.
// Anything SIR1 cannot express throws, so a composition never renders subtly wrong.

import { familyIdOf } from "./fonts";

// Slot indices must match the enum in csrc/qjs_bridge.c.
const enum Slot {
  Position, Display, FlexDirection, FlexWrap, Justify, AlignItems, BoxSizing,
  WidthUnit, HeightUnit, BasisUnit, Width, Height, MaxWidth,
  Left, Top, Right, Bottom, Grow, Shrink, Basis,
  PadTop, PadRight, PadBottom, PadLeft,
  MarginTop, MarginRight, MarginBottom, MarginLeft,
  RowGap, ColGap, BgColor, BorderWidth, BorderColor, BorderRadius, Opacity,
  TextColor, FontSize, FontWeight, LineHeight,
  HasShadow, HasTransform, GradCount, GradAngle, GradStops,
  Shadow = GradStops + 16, Transform = Shadow + 5,
  FontFamily = Transform + 6, FontStyle, ObjectFit,
}
const MAX_STOPS = 8;
const enum Unit { Auto, Px, Percent }

type Native = {
  slots: Float64Array;
  reset(): void;
  begin(width: number, height: number): void;
  box(parent: number): number;
  text(
    parent: number, text: string, trim: number, color: number, size: number, weight: number, lineHeight: number,
    family: number, italic: number,
  ): number;
  image(parent: number, path: string): number;
  video(parent: number, path: string, time: number, muted: boolean, volume: number): number;
  svg(parent: number, x: number, y: number, width: number, height: number, dlr1: Uint8Array): number;
  /** [width, height], from the header of an image file. */
  probeImage(path: string): number[] | undefined;
  /** [width, height, seconds, has sound] of an MP4, QuickTime, M4A or WAV file; 0 where unknown. */
  probeMedia(path: string): number[] | undefined;
};
export const native: Native = (globalThis as any).__sirNative;
if (!native) throw new Error("This bundle must run inside the hgb QuickJS bridge");
const S = native.slots;

/** Size given in px for the element whose style was just applied, 0 for any other. */
export const pxWidth = (): number => (S[Slot.WidthUnit] === Unit.Px ? S[Slot.Width] : 0);
export const pxHeight = (): number => (S[Slot.HeightUnit] === Unit.Px ? S[Slot.Height] : 0);
/**
 * Sets the size that an image, video or <svg> has by itself, and with it the aspect ratio. These have
 * no children, so SIR1 carries it in their gaps: column gap = width, row gap = height, 0 = unknown.
 */
export function setNaturalSize(width: number, height: number): void {
  S[Slot.ColGap] = width;
  S[Slot.RowGap] = height;
}

// Typography inherited by the element being walked. lineHeightPx >= 0 means the
// line height was an absolute length and must be re-divided by each font size.
// SIR1 value for `line-height: normal`, which layout resolves from the font.
export const NORMAL_LINE_HEIGHT = -1;

const INITIAL = {
  color: 0x000000ff, fontSize: 16, fontWeight: 400, lineHeight: NORMAL_LINE_HEIGHT, lineHeightPx: -1,
  fontFamily: 0, fontStyle: 0,
};
export type Typography = typeof INITIAL;
export let inherited: Typography = { ...INITIAL };

/** Starts a new scope: changes to `inherited` no longer affect the returned value. */
export function saveTypography(): Typography {
  const saved = inherited;
  inherited = { ...saved };
  return saved;
}
export function restoreTypography(saved: Typography): void {
  inherited = saved;
}
export function resetTypography(): void {
  inherited = { ...INITIAL };
}

export const viewport = { width: 0, height: 0 };
export function setViewport(width: number, height: number): void {
  viewport.width = width;
  viewport.height = height;
}

const bad = (property: string, value: unknown): never => {
  throw new Error(`Unsupported style ${property}: ${JSON.stringify(value) ?? String(value)}`);
};

// Parsed values for repeated strings. Animated strings are unbounded, so a full
// cache is simply dropped.
class Cache<T> {
  private map = new Map<string, T>();
  get(key: string, make: (key: string) => T): T {
    let value = this.map.get(key);
    if (value === undefined) {
      value = make(key);
      if (this.map.size >= 1024) this.map.clear();
      this.map.set(key, value);
    }
    return value;
  }
}

// ---- Lengths ---------------------------------------------------------------

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const DIMENSION = new RegExp(`^(${NUMBER})([a-z%]*)$`, "i");
const UNITS: Record<string, () => number> = {
  px: () => 1,
  em: () => inherited.fontSize,
  rem: () => 16,
  vw: () => viewport.width / 100,
  vh: () => viewport.height / 100,
};

function finite(property: string, value: number): number {
  if (value - value !== 0) bad(property, String(value));
  return value;
}

function px(property: string, value: any): number {
  if (typeof value === "number") return finite(property, value);
  if (typeof value === "string") {
    const m = DIMENSION.exec(value.trim());
    if (m) {
      const n = +m[1];
      if (n === 0) return 0;
      const unit = UNITS[m[2].toLowerCase()];
      if (unit) return finite(property, n * unit());
    }
  }
  return bad(property, value);
}

function nonNegativePx(property: string, value: any): number {
  const n = px(property, value);
  return n < 0 ? bad(property, value) : n;
}

function size(property: string, value: any, unitSlot: number, valueSlot: number): void {
  if (value === "auto") {
    S[unitSlot] = Unit.Auto;
    S[valueSlot] = 0;
  } else if (typeof value === "string" && value.endsWith("%")) {
    const n = +value.slice(0, -1);
    if (!(n >= 0) || value.length === 1) bad(property, value);
    S[unitSlot] = Unit.Percent;
    S[valueSlot] = finite(property, n);
  } else {
    S[unitSlot] = Unit.Px;
    S[valueSlot] = nonNegativePx(property, value);
  }
}

const inset = (property: string, value: any): number => (value === "auto" ? NaN : px(property, value));

// Splits on whitespace (or commas) outside parentheses.
function split(value: string, comma: boolean): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= value.length; i++) {
    const c = i < value.length ? value[i] : comma ? "," : " ";
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && (comma ? c === "," : c === " " || c === "\n" || c === "\t")) {
      if (i > start || comma) parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  return parts;
}

type LengthParser = (property: string, value: any) => number;
function sides(property: string, value: any, top: number, parse: LengthParser): void {
  if (typeof value === "number") {
    S[top] = S[top + 1] = S[top + 2] = S[top + 3] = parse(property, value);
    return;
  }
  const v = split(String(value), false).map((part) => parse(property, part));
  if (v.length < 1 || v.length > 4) bad(property, value);
  S[top] = v[0];
  S[top + 1] = v[1] ?? v[0];
  S[top + 2] = v[2] ?? v[0];
  S[top + 3] = v[3] ?? v[1] ?? v[0];
}

// ---- Colors ----------------------------------------------------------------

const NAMED: Record<string, number> = {
  transparent: 0, black: 0x000000ff, white: 0xffffffff, red: 0xff0000ff, green: 0x008000ff,
  blue: 0x0000ffff, yellow: 0xffff00ff, orange: 0xffa500ff, purple: 0x800080ff, pink: 0xffc0cbff,
  gray: 0x808080ff, grey: 0x808080ff, silver: 0xc0c0c0ff, maroon: 0x800000ff, olive: 0x808000ff,
  lime: 0x00ff00ff, aqua: 0x00ffffff, cyan: 0x00ffffff, teal: 0x008080ff, navy: 0x000080ff,
  fuchsia: 0xff00ffff, magenta: 0xff00ffff, gold: 0xffd700ff, tomato: 0xff6347ff, coral: 0xff7f50ff,
  brown: 0xa52a2aff, indigo: 0x4b0082ff, violet: 0xee82eeff, crimson: 0xdc143cff,
};
const colorCache = new Cache<number>();
const byte = (n: number) => Math.min(255, Math.max(0, Math.round(n)));
const COMPONENT = new RegExp(`^(${NUMBER})(%?)$`, "i");

function parseColor(text: string): number {
  const s = text.trim().toLowerCase();
  if (/^#[0-9a-f]+$/.test(s)) {
    let hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) hex = hex.replace(/./g, "$&$&");
    if (hex.length === 6) hex += "ff";
    if (hex.length === 8) return parseInt(hex, 16);
  }
  const fn = /^rgba?\(([^()]*)\)$/.exec(s);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter((part) => part !== "");
    const values = parts.map((part, i) => {
      const m = COMPONENT.exec(part);
      if (!m) return NaN;
      return i === 3 ? (m[2] ? +m[1] / 100 : +m[1]) * 255 : m[2] ? +m[1] * 2.55 : +m[1];
    });
    if (values.length === 3) values.push(255);
    if (values.length === 4 && values.every((n) => n === n)) {
      const [r, g, b, a] = values.map(byte);
      return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    }
  }
  if (Object.hasOwn(NAMED, s)) return NAMED[s];
  return bad("color", text);
}

export function color(property: string, value: any): number {
  if (typeof value !== "string") return bad(property, value);
  if (value === "currentColor" || value === "currentcolor") return inherited.color;
  return colorCache.get(value, parseColor);
}

// ---- Borders and shadows ---------------------------------------------------

const BORDER_WIDTHS: Record<string, number> = { thin: 1, medium: 3, thick: 5 };

function border(value: any): void {
  let width = 3;
  let style = "none";
  let rgba = inherited.color;
  if (value === 0) value = "none";
  if (typeof value !== "string") bad("border", value);
  for (const part of split(value, false)) {
    if (part === "none" || part === "hidden" || part === "solid") style = part;
    else if (part in BORDER_WIDTHS) width = BORDER_WIDTHS[part];
    else if (/^[\d.+-]/.test(part)) width = nonNegativePx("border", part);
    else if (/^(dashed|dotted|double|groove|ridge|inset|outset)$/.test(part)) bad("border", value);
    else rgba = color("border", part);
  }
  S[Slot.BorderWidth] = width;
  S[Slot.BorderColor] = rgba;
  borderStyle = style;
}

function boxShadow(value: any): void {
  if (value === "none") {
    S[Slot.HasShadow] = 0;
    return;
  }
  if (typeof value !== "string" || split(value, true).length !== 1) bad("boxShadow", value);
  const lengths: number[] = [];
  let rgba = inherited.color;
  for (const part of split(value, false)) {
    if (/^[\d.+-]/.test(part)) lengths.push(px("boxShadow", part));
    else rgba = color("boxShadow", part);
  }
  if (lengths.length < 2 || lengths.length > 4 || lengths[2] < 0) bad("boxShadow", value);
  S[Slot.HasShadow] = 1;
  for (let i = 0; i < 4; i++) S[Slot.Shadow + i] = lengths[i] ?? 0;
  S[Slot.Shadow + 4] = rgba;
}

function borderRadius(style: any): void {
  const value = style.borderRadius;
  if (typeof value === "string") {
    const parts = split(value, false);
    if (parts.length > 1 && parts.some((part) => part !== parts[0])) bad("borderRadius", value);
    if (parts[0]?.endsWith("%")) {
      // Only a square of known size turns a percentage into one radius.
      const w = S[Slot.Width];
      if (S[Slot.WidthUnit] !== Unit.Px || S[Slot.HeightUnit] !== Unit.Px || w !== S[Slot.Height]) {
        bad("borderRadius", value);
      }
      const extra = S[Slot.BoxSizing] === 1 ? 0 : S[Slot.PadLeft] + S[Slot.PadRight] + 2 * S[Slot.BorderWidth];
      if (extra !== (S[Slot.BoxSizing] === 1 ? 0 : S[Slot.PadTop] + S[Slot.PadBottom] + 2 * S[Slot.BorderWidth])) {
        bad("borderRadius", value);
      }
      const n = +parts[0].slice(0, -1);
      if (!(n >= 0)) bad("borderRadius", value);
      S[Slot.BorderRadius] = ((w + extra) * Math.min(n, 50)) / 100;
      return;
    }
    S[Slot.BorderRadius] = nonNegativePx("borderRadius", parts[0]);
    return;
  }
  S[Slot.BorderRadius] = nonNegativePx("borderRadius", value);
}

// ---- Gradients -------------------------------------------------------------

const SIDES: Record<string, number> = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270 };
const ANGLE = new RegExp(`^(${NUMBER})(deg|rad|grad|turn)$`, "i");
const DEGREES: Record<string, number> = { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360 };

function degrees(property: string, text: string): number {
  const m = ANGLE.exec(text);
  if (m) return +m[1] * DEGREES[m[2].toLowerCase()];
  return +text === 0 && text !== "" ? 0 : bad(property, text);
}

const stopCache = new Cache<number[]>();

// Returns [pos, color, pos, color, ...] with missing positions filled in.
function parseStops(text: string): number[] {
  const positions: (number | null)[] = [];
  const colors: number[] = [];
  for (const stop of split(text, true)) {
    const [name, ...at] = split(stop, false);
    if (name === undefined || at.length > 2) bad("backgroundImage", text);
    const rgba = color("backgroundImage", name);
    if (at.length === 0) at.push("");
    for (const position of at) {
      let p: number | null = null;
      if (position !== "") {
        const m = COMPONENT.exec(position);
        if (!m || (m[2] !== "%" && +m[1] !== 0)) bad("backgroundImage", text);
        p = +m![1] / 100;
        if (p < 0 || p > 1) bad("backgroundImage", text);
      }
      positions.push(p);
      colors.push(rgba);
    }
  }
  const n = positions.length;
  if (n < 2 || n > MAX_STOPS) bad("backgroundImage", text);
  positions[0] ??= 0;
  positions[n - 1] ??= 1;
  let max = 0;
  for (let i = 0; i < n; i++) {
    const p = positions[i];
    if (p !== null) positions[i] = max = Math.max(max, p);
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    if (positions[i] === null) {
      let end = i;
      while (positions[end] === null) end++;
      const start = positions[i - 1]!;
      const step = (positions[end]! - start) / (end - i + 1);
      for (let k = i; k < end; k++) positions[k] = start + step * (k - i + 1);
    }
    out.push(positions[i]!, colors[i]);
  }
  return out;
}

function backgroundImage(value: any): void {
  if (value === "none") {
    S[Slot.GradCount] = 0;
    return;
  }
  if (typeof value !== "string") bad("backgroundImage", value);
  const text = value.trim();
  if (!text.startsWith("linear-gradient(") || split(text, true).length !== 1 || !text.endsWith(")")) {
    bad("backgroundImage", value);
  }
  let body = text.slice(16, -1).trim();
  let angle = 180;
  // The angle is often animated while the stops are not, so cache only the stops.
  const comma = body.indexOf(",");
  const head = body.slice(0, Math.max(comma, 0)).trim();
  if (head.startsWith("to ")) {
    angle = SIDES[head.replace(/\s+/g, " ")] ?? bad("backgroundImage", value);
    body = body.slice(comma + 1);
  } else if (/^[\d.+-]/.test(head)) {
    angle = degrees("backgroundImage", head);
    body = body.slice(comma + 1);
  }
  const stops = stopCache.get(body, parseStops);
  S[Slot.GradCount] = stops.length / 2;
  S[Slot.GradAngle] = angle;
  for (let i = 0; i < stops.length; i++) S[Slot.GradStops + i] = stops[i];
}

function background(value: any): void {
  S[Slot.GradCount] = 0;
  S[Slot.BgColor] = 0;
  if (value === "none") return;
  if (typeof value === "string" && value.trimStart().startsWith("linear-gradient(")) backgroundImage(value);
  else S[Slot.BgColor] = color("background", value);
}

// ---- Transforms ------------------------------------------------------------

const TRANSFORM_FN = /\s*([a-z0-9]+)\(([^()]*)\)\s*/giy;

function scaleFactor(text: string): number {
  const m = COMPONENT.exec(text);
  return m ? (m[2] ? +m[1] / 100 : +m[1]) : bad("transform", text);
}

function transform(value: any): void {
  if (value === "none") {
    S[Slot.HasTransform] = 0;
    return;
  }
  if (typeof value !== "string") bad("transform", value);
  let a = 1, b = 0, c = 0, d = 1, tx = 0, ty = 0; // [a b tx; c d ty]
  let end = 0;
  TRANSFORM_FN.lastIndex = 0;
  for (let m = TRANSFORM_FN.exec(value); m; m = TRANSFORM_FN.exec(value)) {
    end = TRANSFORM_FN.lastIndex;
    const args = m[2].split(",").map((arg) => arg.trim());
    let A = 1, B = 0, C = 0, D = 1, X = 0, Y = 0;
    let arity = 1;
    switch (m[1].toLowerCase()) {
      case "translatex":
        X = px("transform", args[0]);
        break;
      case "translatey":
        Y = px("transform", args[0]);
        break;
      case "translate":
        arity = 2;
        X = px("transform", args[0]);
        if (args.length > 1) Y = px("transform", args[1]);
        break;
      case "scale":
        arity = 2;
        A = scaleFactor(args[0]);
        D = args.length > 1 ? scaleFactor(args[1]) : A;
        break;
      case "scalex":
        A = scaleFactor(args[0]);
        break;
      case "scaley":
        D = scaleFactor(args[0]);
        break;
      case "rotate":
      case "rotatez": {
        const r = (degrees("transform", args[0]) * Math.PI) / 180;
        A = D = Math.cos(r);
        C = Math.sin(r);
        B = -C;
        break;
      }
      case "skewx":
        B = Math.tan((degrees("transform", args[0]) * Math.PI) / 180);
        break;
      case "skewy":
        C = Math.tan((degrees("transform", args[0]) * Math.PI) / 180);
        break;
      case "matrix":
        arity = 6;
        if (args.length !== 6) bad("transform", value);
        [A, C, B, D, X, Y] = args.map(scaleFactor);
        break;
      default:
        bad("transform", value);
    }
    if (args.length > arity) bad("transform", value);
    const na = a * A + b * C;
    const nb = a * B + b * D;
    const nc = c * A + d * C;
    const nd = c * B + d * D;
    tx += a * X + b * Y;
    ty += c * X + d * Y;
    a = na;
    b = nb;
    c = nc;
    d = nd;
  }
  if (end === 0 || end !== value.length) bad("transform", value);
  S[Slot.HasTransform] = 1;
  S[Slot.Transform] = finite("transform", a);
  S[Slot.Transform + 1] = finite("transform", b);
  S[Slot.Transform + 2] = finite("transform", c);
  S[Slot.Transform + 3] = finite("transform", d);
  S[Slot.Transform + 4] = finite("transform", tx);
  S[Slot.Transform + 5] = finite("transform", ty);
}

// ---- Flex ------------------------------------------------------------------

function factor(property: string, value: any): number {
  const n = typeof value === "string" && value.trim() !== "" ? +value : value;
  return typeof n === "number" && n >= 0 ? finite(property, n) : bad(property, value);
}

function basis(value: any): void {
  size("flexBasis", value, Slot.BasisUnit, Slot.Basis);
}

function flex(value: any): void {
  if (value === "none") value = "0 0 auto";
  else if (value === "auto") value = "1 1 auto";
  else if (value === "initial") value = "0 1 auto";
  const parts = typeof value === "number" ? [value] : split(String(value), false);
  const isNumber = (part: any) => part !== undefined && part !== "" && +part === +part;
  let i = 0;
  let grow = 1;
  let shrink = 1;
  // An omitted basis is 0%, as in browsers.
  let base: any = "0%";
  if (isNumber(parts[i])) {
    grow = factor("flex", parts[i++]);
    if (isNumber(parts[i])) shrink = factor("flex", parts[i++]);
  }
  if (i < parts.length) base = parts[i++];
  if (i < parts.length || parts.length === 0) bad("flex", value);
  S[Slot.Grow] = grow;
  S[Slot.Shrink] = shrink;
  basis(base);
}

// ---- Property table --------------------------------------------------------

const keyword =
  (slot: number, values: Record<string, number>) =>
  (value: any, property: string): void => {
    const n = Object.hasOwn(values, value) ? values[value] : undefined;
    S[slot] = n === undefined ? bad(property, value) : n;
  };
const length =
  (slot: number, parse: LengthParser) =>
  (value: any, property: string): void => {
    S[slot] = parse(property, value);
  };
const gapLength: LengthParser = (property, value) => (value === "normal" ? 0 : nonNegativePx(property, value));

// `position: static` ignores insets; borders without a style have no width.
let isStatic = true;
let borderStyle = "none";

const PROPERTIES: Record<string, (value: any, property: string, style: any) => void> = {
  position: (value) => {
    isStatic = value === "static";
    if (value === "absolute") S[Slot.Position] = 1;
    else if (value === "relative" || isStatic) S[Slot.Position] = 0;
    else bad("position", value);
  },
  display: keyword(Slot.Display, { block: 0, flex: 1, "inline-block": 2, inline: 2, none: 3 }),
  flexDirection: keyword(Slot.FlexDirection, { row: 0, column: 1 }),
  flexWrap: keyword(Slot.FlexWrap, { nowrap: 0, wrap: 1 }),
  justifyContent: keyword(Slot.Justify, {
    normal: 0, "flex-start": 0, start: 0, left: 0, center: 1, "flex-end": 2, end: 2, right: 2, "space-between": 3,
  }),
  alignItems: keyword(Slot.AlignItems, {
    normal: 0, stretch: 0, "flex-start": 1, start: 1, center: 2, "flex-end": 3, end: 3,
  }),
  boxSizing: keyword(Slot.BoxSizing, { "content-box": 0, "border-box": 1 }),
  width: (value) => size("width", value, Slot.WidthUnit, Slot.Width),
  height: (value) => size("height", value, Slot.HeightUnit, Slot.Height),
  maxWidth: (value) => {
    S[Slot.MaxWidth] = value === "none" ? NaN : nonNegativePx("maxWidth", value);
  },
  left: length(Slot.Left, inset),
  top: length(Slot.Top, inset),
  right: length(Slot.Right, inset),
  bottom: length(Slot.Bottom, inset),
  inset: (value) => {
    const v = typeof value === "number" ? [value] : split(String(value), false);
    if (v.length < 1 || v.length > 4) bad("inset", value);
    S[Slot.Top] = inset("inset", v[0]);
    S[Slot.Right] = inset("inset", v[1] ?? v[0]);
    S[Slot.Bottom] = inset("inset", v[2] ?? v[0]);
    S[Slot.Left] = inset("inset", v[3] ?? v[1] ?? v[0]);
  },
  flex,
  flexGrow: length(Slot.Grow, factor),
  flexShrink: length(Slot.Shrink, factor),
  flexBasis: basis,
  padding: (value) => sides("padding", value, Slot.PadTop, nonNegativePx),
  paddingTop: length(Slot.PadTop, nonNegativePx),
  paddingRight: length(Slot.PadRight, nonNegativePx),
  paddingBottom: length(Slot.PadBottom, nonNegativePx),
  paddingLeft: length(Slot.PadLeft, nonNegativePx),
  margin: (value) => sides("margin", value, Slot.MarginTop, px),
  marginTop: length(Slot.MarginTop, px),
  marginRight: length(Slot.MarginRight, px),
  marginBottom: length(Slot.MarginBottom, px),
  marginLeft: length(Slot.MarginLeft, px),
  gap: (value) => {
    const v = typeof value === "number" ? [value] : split(String(value), false);
    if (v.length < 1 || v.length > 2) bad("gap", value);
    S[Slot.RowGap] = gapLength("gap", v[0]);
    S[Slot.ColGap] = gapLength("gap", v[1] ?? v[0]);
  },
  rowGap: length(Slot.RowGap, gapLength),
  columnGap: length(Slot.ColGap, gapLength),
  background,
  backgroundColor: length(Slot.BgColor, color),
  backgroundImage,
  border,
  borderWidth: length(Slot.BorderWidth, (property, value) => BORDER_WIDTHS[value] ?? nonNegativePx(property, value)),
  borderColor: length(Slot.BorderColor, color),
  borderStyle: (value) => {
    if (value !== "none" && value !== "hidden" && value !== "solid") bad("borderStyle", value);
    borderStyle = value;
  },
  borderRadius: () => {}, // resolved last: percentages depend on the size
  boxShadow,
  transform,
  opacity: (value) => {
    const n = typeof value === "string" ? scaleFactor(value) : value;
    if (typeof n !== "number") bad("opacity", value);
    S[Slot.Opacity] = Math.min(1, Math.max(0, finite("opacity", n)));
  },
  // Resolved before everything else, see applyStyle().
  color: () => {},
  fontSize: () => {},
  fontWeight: () => {},
  lineHeight: () => {},
  fontFamily: () => {},
  fontStyle: () => {},
  objectFit: keyword(Slot.ObjectFit, { fill: 0, contain: 1, cover: 2, none: 3 }),
};

// No visual effect in this renderer.
for (const name of (
  "cursor userSelect WebkitUserSelect pointerEvents willChange WebkitFontSmoothing " +
  "MozOsxFontSmoothing textRendering backfaceVisibility"
).split(" ")) {
  PROPERTIES[name] = () => {};
}

// Accepted only when set to the value the renderer already implements.
const onlyValues: Record<string, any[]> = {
  overflow: ["visible"], overflowX: ["visible"], overflowY: ["visible"], visibility: ["visible"],
  textAlign: ["left", "start"], textTransform: ["none"], textDecoration: ["none"],
  whiteSpace: ["normal"], wordBreak: ["normal"], overflowWrap: ["normal"], letterSpacing: ["normal", 0],
  wordSpacing: ["normal", 0], minWidth: ["auto", 0], minHeight: ["auto", 0], maxHeight: ["none"],
  alignSelf: ["auto"], order: [0], zIndex: ["auto"], filter: ["none"],
  transformOrigin: ["center", "center center", "50% 50%"],
  objectPosition: ["center", "center center", "50% 50%"],
};
for (const name in onlyValues) {
  PROPERTIES[name] = (value) => {
    if (!onlyValues[name].includes(value)) bad(name, value);
  };
}

const HEADINGS: Record<string, [size: number, margin: number]> = {
  h1: [2, 0.67], h2: [1.5, 0.83], h3: [1.17, 1], h4: [1, 1.33], h5: [0.83, 1.67], h6: [0.67, 2.33],
};
const INLINE_TAGS = new Set(["span", "strong", "b", "label", "img", "svg", "@video"]);

function setFontSize(value: number): void {
  inherited.fontSize = value;
  if (inherited.lineHeightPx >= 0) inherited.lineHeight = value > 0 ? inherited.lineHeightPx / value : 0;
}

// Browser default styles for the supported tags.
export function applyDefaults(tag: string): void {
  if (tag === "div") return;
  if (INLINE_TAGS.has(tag)) {
    S[Slot.Display] = 2;
    if (tag === "strong" || tag === "b") inherited.fontWeight = 700;
    else if (tag === "@video") S[Slot.ObjectFit] = 1;
    return;
  }
  const heading = HEADINGS[tag];
  if (heading) {
    setFontSize(inherited.fontSize * heading[0]);
    inherited.fontWeight = 700;
  }
}

function applyTypography(style: any): void {
  const { color: c, fontSize, fontWeight, lineHeight, fontFamily, fontStyle } = style;
  if (fontSize !== undefined && fontSize !== null && fontSize !== "inherit") {
    // em and % here refer to the parent's font size, which is still current.
    setFontSize(
      typeof fontSize === "string" && fontSize.endsWith("%")
        ? (inherited.fontSize * factor("fontSize", fontSize.slice(0, -1))) / 100
        : nonNegativePx("fontSize", fontSize),
    );
  }
  if (c !== undefined && c !== null && c !== "inherit") inherited.color = color("color", c);
  if (fontWeight !== undefined && fontWeight !== null && fontWeight !== "inherit") {
    const n = fontWeight === "bold" ? 700 : fontWeight === "normal" ? 400 : +fontWeight;
    if (!(n >= 1 && n <= 1000)) bad("fontWeight", fontWeight);
    inherited.fontWeight = Math.round(n);
  }
  if (typeof fontFamily === "string" && fontFamily !== "" && fontFamily !== "inherit") {
    inherited.fontFamily = familyIdOf(fontFamily);
  }
  if (fontStyle !== undefined && fontStyle !== null && fontStyle !== "" && fontStyle !== "inherit") {
    const italic = fontStyle === "italic" || /^oblique\b/.test(fontStyle);
    if (!italic && fontStyle !== "normal") bad("fontStyle", fontStyle);
    inherited.fontStyle = italic ? 1 : 0;
  }
  if (lineHeight !== undefined && lineHeight !== null && lineHeight !== "inherit") {
    inherited.lineHeightPx = -1;
    if (lineHeight === "normal") inherited.lineHeight = NORMAL_LINE_HEIGHT;
    else if (typeof lineHeight === "number" || +lineHeight === +lineHeight) {
      inherited.lineHeight = factor("lineHeight", lineHeight);
    } else {
      inherited.lineHeightPx = lineHeight.endsWith("%")
        ? (inherited.fontSize * factor("lineHeight", lineHeight.slice(0, -1))) / 100
        : nonNegativePx("lineHeight", lineHeight);
      setFontSize(inherited.fontSize);
    }
  }
}

// Fills the slots for one element and updates `inherited` for its children.
// Returns the resolved display value.
export function applyStyle(tag: string, style: any): number {
  isStatic = true;
  borderStyle = "none";
  if (style !== undefined && style !== null) applyTypography(style);
  if (tag === "p" || HEADINGS[tag] !== undefined) {
    S[Slot.MarginTop] = S[Slot.MarginBottom] = inherited.fontSize * (HEADINGS[tag]?.[1] ?? 1);
  }
  S[Slot.BorderColor] = inherited.color;
  S[Slot.BorderWidth] = BORDER_WIDTHS.medium;
  if (style !== undefined && style !== null) {
    for (const property in style) {
      const value = style[property];
      if (value === undefined || value === null || typeof value === "boolean" || value === "") continue;
      const apply = PROPERTIES[property];
      if (apply === undefined) bad(property, value);
      apply(value, property, style);
    }
  }
  if (borderStyle !== "solid" || S[Slot.BorderWidth] === 0) {
    S[Slot.BorderWidth] = 0;
    S[Slot.BorderColor] = 0;
  }
  if (style?.borderRadius) borderRadius(style);
  if (isStatic) S[Slot.Left] = S[Slot.Top] = S[Slot.Right] = S[Slot.Bottom] = NaN;
  // Absolutely positioned inline boxes are blockified.
  if (S[Slot.Position] === 1 && S[Slot.Display] === 2) S[Slot.Display] = 0;
  S[Slot.TextColor] = inherited.color;
  S[Slot.FontSize] = inherited.fontSize;
  S[Slot.FontWeight] = inherited.fontWeight;
  S[Slot.LineHeight] = inherited.lineHeight;
  S[Slot.FontFamily] = inherited.fontFamily;
  S[Slot.FontStyle] = inherited.fontStyle;
  return S[Slot.Display];
}
