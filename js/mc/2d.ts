// Clean-room implementation of the parts of `@motion-canvas/2d` that scenes use.
// Nodes keep their properties in cells and draw themselves as DLR1 commands in
// canvas pixels: translation and uniform scale are baked into the coordinates,
// and only rotated boxes and text need a transformed layer.
import {
  Cell,
  Color,
  DEG2RAD,
  RAD2DEG,
  type SignalValue,
  Vector2,
  callable,
  cellSignal,
  clamp,
  deepLerp,
  isReactive,
  map,
  toColor,
  toVector,
  touch,
  unwrap,
  useScene,
  vectorSignal,
  writeVector,
} from './core';
import { FIT_FILL, PATH_CLOSED, PATH_END_ARROW, PATH_START_ARROW, PATH_STROKE_FIRST, native, probeImage, probeVideo } from './dlr1';
import { type LayoutBox, type TextSegment, ensureLayout, familyId, isItalic, layoutEnabled, solveRoot } from './layout';
import { type Polyline, flattenPath, polylineLength, roundedRect, trimPolyline } from './svg-path';

export { jsx, jsxs, jsxDEV, Fragment } from './jsx-runtime';

// ---- Matrices --------------------------------------------------------------

/** The 2D subset of DOMMatrix. */
export class Matrix {
  constructor(
    readonly a = 1,
    readonly b = 0,
    readonly c = 0,
    readonly d = 1,
    readonly e = 0,
    readonly f = 0,
  ) {}
  multiply(m: Matrix): Matrix {
    return new Matrix(
      this.a * m.a + this.c * m.b,
      this.b * m.a + this.d * m.b,
      this.a * m.c + this.c * m.d,
      this.b * m.c + this.d * m.d,
      this.a * m.e + this.c * m.f + this.e,
      this.b * m.e + this.d * m.f + this.f,
    );
  }
  inverse(): Matrix {
    const det = this.a * this.d - this.b * this.c;
    const { a, b, c, d, e, f } = this;
    return new Matrix(d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det);
  }
  get m41() { return this.e; }
  get m42() { return this.f; }
}

// ---- Styles ----------------------------------------------------------------

export class Gradient {
  props: any;
  constructor(props: any) {
    this.props = props;
  }
  type() { return unwrap(this.props.type) ?? 'linear'; }
  point(name: 'from' | 'to'): Vector2 {
    const { [name]: both, [`${name}X`]: x, [`${name}Y`]: y } = this.props;
    const base = toVector(unwrap(both) ?? 0);
    return new Vector2(unwrap(x) ?? base.x, unwrap(y) ?? base.y);
  }
  fromRadius(): number { return unwrap(this.props.fromRadius) ?? 0; }
  toRadius(): number { return unwrap(this.props.toRadius) ?? 0; }
  /** `[offset, color, ...]` in order, with the colors faded by `alpha`. */
  stops(alpha: number): number[] {
    const stops = (unwrap(this.props.stops) ?? []).map((stop: any) => [unwrap(stop.offset), fade(toColor(unwrap(stop.color)), alpha)]);
    return stops.sort((a: number[], b: number[]) => a[0] - b[0]).flat();
  }
}

export class Filter {
  readonly name: string;
  readonly value: Cell;
  constructor(name: string, value: SignalValue<number>) {
    this.name = name;
    this.value = new Cell(value);
  }
}
export const blur = (value: SignalValue<number> = 0) => new Filter('blur', value);

const toPaint = (raw: any) => (raw === null || raw === undefined ? null : raw instanceof Gradient ? raw : Color.from(raw));

/** The packed color with its alpha multiplied by `alpha`. */
function fade(color: Color | null, alpha: number): number {
  if (color === null) return 0;
  const packed = color.packed();
  if (alpha >= 1) return packed;
  const rgb = packed - (packed % 256);
  return rgb + Math.round(clamp(0, 1, color.a) * alpha * 255);
}

const CAPS: Record<string, number> = { butt: 0, round: 1, square: 2 };
const JOINS: Record<string, number> = { miter: 0, round: 1, bevel: 2 };

// ---- Properties ------------------------------------------------------------

const SIDES = ['Top', 'Right', 'Bottom', 'Left'];
const CORNERS = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'];
const FONT_PROPS = new Set(['fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'lineHeight', 'letterSpacing', 'textWrap', 'textAlign']);

const DEFAULTS: Record<string, any> = {
  x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0, opacity: 1, zIndex: 0,
  filters: null, shadowColor: null, shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
  offsetX: 0, offsetY: 0, layout: null, clip: false,
  width: null, height: null, minWidth: null, minHeight: null, maxWidth: null, maxHeight: null, ratio: null,
  direction: 'row', basis: null, grow: 0, shrink: 1, wrap: 'nowrap',
  justifyContent: 'start', alignContent: 'normal', alignItems: 'stretch', alignSelf: 'auto', columnGap: 0, rowGap: 0,
  fontFamily: 'Roboto', fontSize: 48, fontStyle: 'normal', fontWeight: 400, lineHeight: '120%', letterSpacing: 0,
  textWrap: false, textAlign: 'start', textDirection: 'ltr',
  fill: null, stroke: null, strokeFirst: false, lineWidth: 0, lineJoin: 'miter', lineCap: 'butt', lineDash: null, lineDashOffset: 0,
  closed: false, start: 0, end: 1, startOffset: 0, endOffset: 0, startArrow: false, endArrow: false, arrowSize: 24,
  startAngle: 0, endAngle: 360, counterclockwise: false, points: null, data: '', text: '',
  src: null, alpha: 1, smoothing: true, time: 0, loop: false, playbackRate: 1, volume: 1,
};
/** Only images and videos have signals for these: components may use the names for themselves. */
const MEDIA_PROPS = ['src', 'alpha', 'smoothing'];
const VIDEO_PROPS = ['loop', 'playbackRate', 'volume'];
for (const side of SIDES) DEFAULTS[`padding${side}`] = DEFAULTS[`margin${side}`] = 0;
for (const corner of CORNERS) DEFAULTS[`radius${corner}`] = 0;

const same = (value: any) => value;
const toPlain = (value: any) => (value === undefined ? null : value);
const PARSERS: Record<string, (raw: any) => any> = {
  fill: toPaint, stroke: toPaint, shadowColor: toColor, text: raw => (raw === null || raw === undefined ? '' : String(raw)),
  width: toPlain, height: toPlain,
};
const paintLerp = (from: any, to: any, value: number) => {
  if (from instanceof Gradient || to instanceof Gradient) return value < 0.5 ? from : to;
  return Color.lerp(from, to, value);
};
const LERPS: Record<string, any> = { fill: paintLerp, stroke: paintLerp, shadowColor: Color.lerp };

/** Vector properties and the cells of their two components. */
const VECTORS: Record<string, [string, string]> = {
  position: ['x', 'y'], scale: ['scaleX', 'scaleY'], skew: ['skewX', 'skewY'], offset: ['offsetX', 'offsetY'],
  size: ['width', 'height'], gap: ['columnGap', 'rowGap'], shadowOffset: ['shadowOffsetX', 'shadowOffsetY'],
};
/** Four-sided properties and the cells of their sides. */
const SPACINGS: Record<string, string[]> = {
  padding: SIDES.map(side => `padding${side}`), margin: SIDES.map(side => `margin${side}`), radius: CORNERS.map(corner => `radius${corner}`),
};
/** Points of the box that can be read and assigned like a position. */
const ANCHORS: Record<string, [number, number]> = {
  middle: [0, 0], top: [0, -1], bottom: [0, 1], left: [-1, 0], right: [1, 0],
  topLeft: [-1, -1], topRight: [1, -1], bottomLeft: [-1, 1], bottomRight: [1, 1],
};
/** Would change the picture, so ignoring them silently is not an option. */
const UNSUPPORTED = new Set(['shaders', 'composite', 'compositeOperation', 'smoothCorners', 'spawner']);

function toSides(raw: any): number[] {
  if (typeof raw === 'number') return [raw, raw, raw, raw];
  if (Array.isArray(raw)) {
    const [a, b = a, c = a, d = b] = raw;
    return [a, b, c, d];
  }
  return [raw?.top ?? 0, raw?.right ?? 0, raw?.bottom ?? 0, raw?.left ?? 0];
}
const toLengths = (raw: any): any => (raw === null || typeof raw === 'string' ? { x: raw, y: raw } : Array.isArray(raw) ? { x: raw[0], y: raw[1] } : toVector(raw));

// ---- Node ------------------------------------------------------------------

interface Shadow {
  color: Color;
  blur: number;
  dx: number;
  dy: number;
}

/** Number of containers that set fonts for the text inside them. */
let fontContainers = 0;
let zIndexUsed = false;
/** Set while children given as a function are being made. */
let spawning = false;
/** Videos that are playing, in the order they were started. */
export const playingVideos = new Set<Video>();
export function resetNodes(): void {
  fontContainers = 0;
  zIndexUsed = false;
  playingVideos.clear();
}

export type NodeProps = any;
export type LayoutProps = any;
export type ShapeProps = any;
export type RectProps = any;
export type CircleProps = any;
export type LineProps = any;
export type PathProps = any;
export type TxtProps = any;
export type ImgProps = any;
export type VideoProps = any;

export class Node implements LayoutBox {
  static readonly isNodeClass = true;

  readonly key?: string;
  up: Node | null = null;
  protected list: Node[] = [];
  private spawner: Cell | null = null;
  protected cells: Record<string, Cell> = Object.create(null);
  private signals: Record<string, any> | null = null;

  // Layout results, see layout.ts.
  w = 0;
  h = 0;
  cx = 0;
  cy = 0;
  lines: any[] = [];
  solved = 0;

  get isLayout() { return false; }
  get isText() { return false; }

  constructor({ children, key, ...props }: any = {}) {
    this.key = key;
    for (const name in props) if (props[name] !== undefined) this.assign(name, props[name]);
    if (children !== undefined) this.setChildren(children);
  }

  // Properties

  prop(name: string): any {
    const cell = this.cells[name];
    return cell === undefined ? DEFAULTS[name] : cell.read();
  }
  protected cell(name: string): Cell {
    let cell = this.cells[name];
    if (cell === undefined) {
      cell = this.cells[name] = new Cell(DEFAULTS[name], PARSERS[name] ?? same);
      if (FONT_PROPS.has(name) && !this.isText) fontContainers++;
      if (name === 'zIndex') zIndexUsed = true;
    }
    return cell;
  }
  /** Sets any property, including the ones made of several cells. */
  assign(name: string, raw: any): void {
    if (name in DEFAULTS) {
      this.cell(name).write(raw);
    } else if (name in VECTORS) {
      const [x, y] = VECTORS[name].map(part => this.cell(part));
      if (name === 'size' || name === 'gap') {
        const both = new Cell(raw, toLengths);
        x.write(isReactive(raw) ? () => both.read().x : both.value.x);
        y.write(isReactive(raw) ? () => both.read().y : both.value.y);
      } else {
        writeVector(x, y, raw);
      }
    } else if (name in SPACINGS) {
      const sides = new Cell(raw, toSides);
      SPACINGS[name].forEach((part, i) => this.cell(part).write(isReactive(raw) ? () => sides.read()[i] : sides.value[i]));
    } else if (name in ANCHORS) {
      this.moveAnchor(ANCHORS[name], raw);
    } else if (name === 'absolutePosition') {
      this.assign('position', () => toVector(unwrap(raw)).transformAsPoint(this.worldToParent()));
    } else if (UNSUPPORTED.has(name) && raw) {
      throw new Error(`The "${name}" property is not supported by the native renderer`);
    }
  }
  /** Property values as scene code sees them: sizes and flex positions are computed. */
  value(name: string): any {
    return this.prop(name);
  }

  /** The callable signal for a property, created on first use. */
  signal(name: string): any {
    this.signals ??= Object.create(null);
    return (this.signals![name] ??= this.makeSignal(name));
  }
  private makeSignal(name: string): any {
    const single = (part: string, lerp: any = LERPS[part] ?? deepLerp) =>
      callable({ get: () => this.value(part), set: raw => this.assign(part, raw), parse: PARSERS[part] ?? same, lerp }, this);
    if (name in VECTORS) {
      const [x, y] = VECTORS[name];
      const signal = callable(
        { get: () => new Vector2(this.value(x), this.value(y)), set: raw => this.assign(name, raw), parse: toVector, lerp: Vector2.lerp },
        this,
      );
      signal.x = this.signal(x);
      signal.y = this.signal(y);
      return signal;
    }
    if (name in SPACINGS) {
      const parts = SPACINGS[name];
      const lerp = (from: number[], to: number[], value: number) => from.map((side, i) => map(side, to[i], value));
      const signal = callable(
        { get: () => parts.map(part => this.value(part)), set: raw => this.assign(name, raw), parse: toSides, lerp },
        this,
      );
      (name === 'radius' ? CORNERS : SIDES).forEach((side, i) => (signal[side[0].toLowerCase() + side.slice(1)] = this.signal(parts[i])));
      return signal;
    }
    if (name in ANCHORS || name === 'absolutePosition') {
      const get = () => (name in ANCHORS ? this.anchor(ANCHORS[name]) : this.anchorPoint().transformAsPoint(this.parentToWorld()));
      return callable({ get, set: raw => this.assign(name, raw), parse: toVector, lerp: Vector2.lerp }, this);
    }
    const signal = single(name);
    if (name === 'filters') {
      signal.blur = (value?: any, ...rest: any[]) => {
        const list: Filter[] = this.prop('filters') ?? [];
        let filter = list.find(item => item.name === 'blur');
        if (!filter) this.assign('filters', [...list, (filter = blur(0))]);
        return cellSignal(filter.value, map, this)(value, ...rest);
      };
    }
    return signal;
  }

  // Tree

  kids(): Node[] {
    if (this.spawner === null) return this.list;
    const spawned: Node[] = this.spawner.read();
    if (spawned !== this.list) {
      this.list = spawned;
      for (const node of spawned) node.up = this;
    }
    return spawned;
  }
  protected parseChildren(raw: any): Node[] {
    const list = Array.isArray(raw) ? raw.flat(Infinity) : [raw];
    return list.filter(item => item instanceof Node);
  }
  protected setChildren(raw: any): void {
    if (isReactive(raw)) {
      const spawn = () => {
        const outer = spawning;
        spawning = true;
        try {
          return raw();
        } finally {
          spawning = outer;
        }
      };
      this.spawner = new Cell(spawn, value => this.parseChildren(value));
      touch();
      return;
    }
    this.spawner = null;
    this.removeChildren();
    this.add(raw);
  }
  get children(): any {
    const children: any = (raw?: any) => {
      if (raw === undefined) return this.kids().slice();
      this.setChildren(raw);
      return this;
    };
    return children;
  }
  parent(): Node | null { return this.up; }
  view(): Node { return useScene().view; }
  parentAs(): any { return this.up; }
  childAs(index: number): any { return this.kids()[index] ?? null; }
  childrenAs(): any { return this.kids().slice(); }
  peekChildren(): readonly Node[] { return this.kids(); }

  add(raw: any): this { return this.insert(raw, Infinity); }
  insert(raw: any, index = 0): this {
    const added = this.parseChildren(raw);
    if (added.length === 0) return this;
    for (const node of added) {
      node.remove();
      node.up = this;
    }
    const list = this.kids().slice();
    list.splice(Math.min(index, list.length), 0, ...added);
    this.list = list;
    this.spawner = null;
    touch();
    return this;
  }
  remove(): this {
    if (this.up) {
      this.up.list = this.up.kids().filter(node => node !== this);
      this.up.spawner = null;
      this.up = null;
      touch();
    }
    return this;
  }
  removeChildren(): void {
    for (const node of this.list) node.up = null;
    if (this.list.length > 0) touch();
    this.list = [];
  }
  dispose(): void {}
  /** Moves to a new parent without changing the place on screen. */
  reparent(parent: Node): this {
    const position = this.signal('absolutePosition')();
    const world = this.localToWorld();
    parent.add(this);
    const local = parent.worldToLocal().multiply(world);
    this.assign('absolutePosition', position);
    this.assign('position', this.signal('position')());
    this.assign('rotation', Math.atan2(local.b, local.a) * RAD2DEG);
    const x = Math.hypot(local.a, local.b);
    this.assign('scale', [x, (local.a * local.d - local.b * local.c) / x]);
    return this;
  }
  moveTo(index: number): this {
    const parent = this.up;
    if (parent) {
      const list = parent.kids().filter(node => node !== this);
      list.splice(clamp(0, list.length, index), 0, this);
      parent.list = list;
      touch();
    }
    return this;
  }
  private index(): number { return this.up ? this.up.kids().indexOf(this) : 0; }
  move(by = 1): this { return this.moveTo(this.index() + by); }
  moveUp(): this { return this.move(1); }
  moveDown(): this { return this.move(-1); }
  moveToTop(): this { return this.moveTo(Infinity); }
  moveToBottom(): this { return this.moveTo(0); }
  moveBelow(node: Node, directly = false): this {
    const target = node.index();
    if (node.up !== this.up || (!directly && this.index() < target)) return this;
    return this.moveTo(this.index() < target ? target - 1 : target);
  }
  moveAbove(node: Node, directly = false): this {
    const target = node.index();
    if (node.up !== this.up || (!directly && this.index() > target)) return this;
    return this.moveTo(this.index() < target ? target : target + 1);
  }
  findAll(predicate: (node: any) => boolean): any[] {
    return this.kids().flatMap(node => [...(predicate(node) ? [node] : []), ...node.findAll(predicate)]);
  }
  findFirst(predicate: (node: any) => boolean): any { return this.findAll(predicate)[0] ?? null; }
  findLast(predicate: (node: any) => boolean): any { return this.findAll(predicate).at(-1) ?? null; }
  findAncestor(predicate: (node: any) => boolean): any {
    for (let node = this.up; node; node = node.up) if (predicate(node)) return node;
    return null;
  }
  clone(props: any = {}): this {
    const copy = new (this.constructor as any)({});
    for (const name in this.cells) copy.assign(name, this.cells[name].fn ?? this.cells[name].value);
    for (const name in props) copy.assign(name, props[name]);
    copy.add(this.kids().map(node => node.clone()));
    return copy;
  }

  // Space

  /** Position in the parent, before the offset is applied. */
  protected anchorPoint(): Vector2 { return new Vector2(this.value('x'), this.value('y')); }
  /** Vector from the position to the center of the box, in local units. */
  protected centerShift(): Vector2 { return Vector2.zero; }
  localToParent(): Matrix {
    const at = this.anchorPoint();
    const angle = this.prop('rotation') * DEG2RAD;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const shift = this.centerShift();
    let matrix = new Matrix(cos, sin, -sin, cos, at.x, at.y).multiply(new Matrix(this.prop('scaleX'), 0, 0, this.prop('scaleY')));
    const skewX = this.prop('skewX');
    const skewY = this.prop('skewY');
    if (skewX !== 0) matrix = matrix.multiply(new Matrix(1, 0, Math.tan(skewX * DEG2RAD), 1));
    if (skewY !== 0) matrix = matrix.multiply(new Matrix(1, Math.tan(skewY * DEG2RAD), 0, 1));
    return matrix.multiply(new Matrix(1, 0, 0, 1, shift.x, shift.y));
  }
  parentToWorld(): Matrix { return this.up ? this.up.localToWorld() : new Matrix(); }
  worldToParent(): Matrix { return this.parentToWorld().inverse(); }
  localToWorld(): Matrix { return this.parentToWorld().multiply(this.localToParent()); }
  worldToLocal(): Matrix { return this.localToWorld().inverse(); }
  absoluteRotation(): number {
    const { a, b } = this.localToWorld();
    return Math.atan2(b, a) * RAD2DEG;
  }
  absoluteScale(): Vector2 {
    const { a, b, c, d } = this.localToWorld();
    return new Vector2(Math.hypot(a, b), Math.hypot(c, d));
  }
  absoluteOpacity(): number { return this.prop('opacity') * (this.up ? this.up.absoluteOpacity() : 1); }
  protected anchor(origin: [number, number]): Vector2 {
    return new Vector2((origin[0] * this.value('width')) / 2, (origin[1] * this.value('height')) / 2).transformAsPoint(this.localToParent());
  }
  private moveAnchor(origin: [number, number], raw: any): void {
    this.assign('position', () => {
      const { a, b, c, d } = this.localToParent();
      const x = ((this.prop('offsetX') - origin[0]) * this.value('width')) / 2;
      const y = ((this.prop('offsetY') - origin[1]) * this.value('height')) / 2;
      return toVector(unwrap(raw)).add([a * x + c * y, b * x + d * y]);
    });
  }

  // Drawing

  /** Whether drawing the node itself takes more than one command. */
  protected isLayered(_shadow: Shadow | null): boolean { return false; }
  protected paint(_a: number, _b: number, _c: number, _d: number, _e: number, _f: number, _alpha: number, _shadow: Shadow | null): void {}

  /**
   * Draws the node. The matrix maps the parent's space to the canvas, `alpha`
   * is opacity handed down by ancestors that did not need a layer, and `flow`
   * tells whether the closest layout ancestor places its children.
   */
  render(a: number, b: number, c: number, d: number, e: number, f: number, alpha: number, shadow: Shadow | null, flow: boolean): void {
    const cells = this.cells;
    if (cells.opacity !== undefined) alpha *= clamp(0, 1, cells.opacity.read());
    // Less than half of the smallest step of an 8 bit channel.
    if (!(alpha > 0.00196)) return;

    let x: number;
    let y: number;
    let enabled = flow;
    if (this.isLayout) {
      const mode = this.prop('layout');
      if (mode !== null) enabled = !!mode;
      if (enabled && flow) {
        x = this.cx + (cells.offsetX === undefined ? 0 : (cells.offsetX.read() * this.w) / 2);
        y = this.cy + (cells.offsetY === undefined ? 0 : (cells.offsetY.read() * this.h) / 2);
      } else {
        solveRoot(this, enabled);
        x = cells.x === undefined ? 0 : cells.x.read();
        y = cells.y === undefined ? 0 : cells.y.read();
      }
    } else {
      x = cells.x === undefined ? 0 : cells.x.read();
      y = cells.y === undefined ? 0 : cells.y.read();
    }
    e += a * x + c * y;
    f += b * x + d * y;
    const rotation = cells.rotation === undefined ? 0 : cells.rotation.read();
    if (rotation !== 0) {
      const cos = Math.cos(rotation * DEG2RAD);
      const sin = Math.sin(rotation * DEG2RAD);
      const a0 = a;
      const b0 = b;
      a = a0 * cos + c * sin;
      b = b0 * cos + d * sin;
      c = c * cos - a0 * sin;
      d = d * cos - b0 * sin;
    }
    if (cells.scaleX !== undefined) {
      const sx = cells.scaleX.read();
      a *= sx;
      b *= sx;
    }
    if (cells.scaleY !== undefined) {
      const sy = cells.scaleY.read();
      c *= sy;
      d *= sy;
    }
    if (cells.skewX !== undefined || cells.skewY !== undefined) {
      const kx = Math.tan(this.prop('skewX') * DEG2RAD);
      c += a * kx;
      d += b * kx;
      const ky = Math.tan(this.prop('skewY') * DEG2RAD);
      a += c * ky;
      b += d * ky;
    }
    // Invisible, and not invertible either.
    if (a * d - b * c === 0) return;
    if (this.isLayout) {
      const ox = cells.offsetX === undefined ? 0 : (-cells.offsetX.read() * this.w) / 2;
      const oy = cells.offsetY === undefined ? 0 : (-cells.offsetY.read() * this.h) / 2;
      e += a * ox + c * oy;
      f += b * ox + d * oy;
    }

    const kids = this.kids();
    if (cells.shadowColor !== undefined) {
      const color: Color | null = cells.shadowColor.read();
      const radius = this.prop('shadowBlur');
      const dx = this.prop('shadowOffsetX');
      const dy = this.prop('shadowOffsetY');
      if (color !== null && color.a > 0 && (radius > 0 || dx !== 0 || dy !== 0)) {
        const scale = Math.sqrt(Math.abs(a * d - b * c));
        shadow = { color, blur: radius * scale, dx: a * dx + c * dy, dy: b * dx + d * dy };
      }
    }

    const filters: Filter[] | null = cells.filters === undefined ? null : cells.filters.read();
    let blurRadius = 0;
    if (filters) {
      for (const filter of filters) {
        if (filter.name !== 'blur') throw new Error(`The "${filter.name}" filter is not supported by the native renderer`);
        blurRadius = Math.hypot(blurRadius, filter.value.read());
      }
      blurRadius *= Math.sqrt(Math.abs(a * d - b * c));
    }

    // Opacity applies to the node as a whole. That only needs a layer when
    // several commands could overlap; otherwise it goes into the colors.
    const drawsItself = this.paint !== Node.prototype.paint;
    const layered = alpha < 1 && (drawsItself ? kids.length > 0 || this.isLayered(shadow) : kids.length > 1);
    if (layered) {
      native.pushLayer(alpha, 0, 0, 0, 1, 0, 0, 1, 0, 0);
      alpha = 1;
    }
    if (blurRadius > 0) native.pushBlur(blurRadius);
    if (drawsItself) this.paint(a, b, c, d, e, f, alpha, shadow);
    if (kids.length > 0) this.renderKids(kids, a, b, c, d, e, f, alpha, shadow, enabled);
    if (blurRadius > 0) native.popBlur();
    if (layered) native.popLayer();
  }

  protected renderKids(kids: Node[], a: number, b: number, c: number, d: number, e: number, f: number, alpha: number, shadow: Shadow | null, flow: boolean): void {
    const clip = this.cells.clip !== undefined && this.cells.clip.read();
    let turned = false;
    if (clip) {
      if (!(this.w > 0 && this.h > 0)) return;
      let scale = a;
      if (b !== 0 || c !== 0 || a <= 0 || d <= 0) {
        // Clips are upright, so draw upright inside a rotated layer.
        scale = pushTurned(a, b, c, d, e, f, 1);
        turned = true;
        a = d = scale;
        b = c = 0;
      }
      native.pushClip(e - (a * this.w) / 2, f - (d * this.h) / 2, a * this.w, d * this.h, this.cornerRadius() * scale);
    }
    if (zIndexUsed && kids.some(node => node.prop('zIndex') !== 0)) {
      kids = kids.slice().sort((p, q) => p.prop('zIndex') - q.prop('zIndex'));
    }
    for (let i = 0; i < kids.length; i++) kids[i].render(a, b, c, d, e, f, alpha, shadow, flow);
    if (clip) native.popClip();
    if (turned) native.popLayer();
  }
  protected cornerRadius(): number { return 0; }
}

/**
 * Opens a layer for content that DLR1 can only draw upright. The content is
 * drawn around (e, f) at the returned scale; the layer does the rest.
 */
function pushTurned(a: number, b: number, c: number, d: number, e: number, f: number, alpha: number): number {
  const scale = Math.sqrt(Math.abs(a * d - b * c));
  native.pushLayer(alpha, 1, e, f, a / scale, c / scale, b / scale, d / scale, 0, 0);
  return scale;
}

// ---- Layout ----------------------------------------------------------------

export class Layout extends Node {
  get isLayout() { return true; }

  prop(name: string): any {
    const cell = this.cells[name];
    if (cell !== undefined) return cell.read();
    if (fontContainers > 0 && FONT_PROPS.has(name)) return this.inherited(name);
    return DEFAULTS[name];
  }
  protected inherited(name: string): any {
    for (let node = this.up; node; node = node.up) {
      if (node.isLayout) return node.prop(name);
    }
    return DEFAULTS[name];
  }
  value(name: string): any {
    if (name === 'width' || name === 'height') {
      ensureLayout(this);
      return name === 'width' ? this.w : this.h;
    }
    if ((name === 'x' || name === 'y') && ensureLayout(this)) {
      return name === 'x' ? this.cx + (this.prop('offsetX') * this.w) / 2 : this.cy + (this.prop('offsetY') * this.h) / 2;
    }
    return this.prop(name);
  }
  protected centerShift(): Vector2 {
    const x = this.prop('offsetX');
    const y = this.prop('offsetY');
    if (x === 0 && y === 0) return Vector2.zero;
    ensureLayout(this);
    return new Vector2((-x * this.w) / 2, (-y * this.h) / 2);
  }
  layoutEnabled(): boolean { return layoutEnabled(this); }
}

// ---- Shapes ----------------------------------------------------------------

export abstract class Shape extends Layout {
  protected strokeWidth(): number {
    const cell = this.cells.lineWidth;
    return cell === undefined || this.prop('stroke') === null ? 0 : cell.read();
  }
  protected isLayered(shadow: Shadow | null): boolean {
    return this.prop('fill') !== null && (shadow !== null || this.strokeWidth() > 0);
  }
  /** Copies the dash pattern to the native scratch space and returns its length. */
  protected writeDash(scale: number): number {
    const cell = this.cells.lineDash;
    const dash: number[] | null = cell === undefined ? null : cell.read();
    if (!dash || dash.length === 0) return 0;
    let total = 0;
    const count = Math.min(dash.length, 255);
    for (let i = 0; i < count; i++) {
      const length = unwrap(dash[i]);
      // As on a canvas, an invalid pattern draws a solid line.
      if (!(length >= 0)) return 0;
      native.dashes[i] = length * scale;
      total += length;
    }
    return total > 0 ? count : 0;
  }
  /** Fills with a color or gradient inside the node's box, upright and centered on (e, f). */
  protected fillBox(paint: Color | Gradient, x: number, y: number, w: number, h: number, radius: number, isCircle: boolean, scale: number, alpha: number): void {
    const cx = x + w / 2;
    const cy = y + h / 2;
    if (paint instanceof Color) {
      const color = fade(paint, alpha);
      if (color % 256 !== 0) native.fillRect(x, y, w, h, radius, color);
      return;
    }
    const from = paint.point('from');
    const to = paint.point('to');
    const stops = paint.stops(alpha);
    const type = paint.type();
    if (type === 'radial') {
      native.radialGradient(
        x, y, w, h, radius, isCircle ? 1 : 0,
        cx + from.x * scale, cy + from.y * scale, paint.fromRadius() * scale,
        cx + to.x * scale, cy + to.y * scale, paint.toRadius() * scale, stops,
      );
      return;
    }
    if (type !== 'linear') throw new Error(`"${type}" gradients are not supported by the native renderer`);
    // DLR1 spans the box like CSS does, so move the stops onto that line.
    const dx = (to.x - from.x) * scale;
    const dy = (to.y - from.y) * scale;
    const length = Math.hypot(dx, dy);
    if (length === 0) return;
    const ux = dx / length;
    const uy = dy / length;
    const span = Math.abs(w * ux) + Math.abs(h * uy);
    const start = from.x * scale * ux + from.y * scale * uy + span / 2;
    for (let i = 0; i < stops.length; i += 2) stops[i] = (start + stops[i] * length) / span;
    native.linearGradient(x, y, w, h, radius, Math.atan2(ux, -uy) * RAD2DEG, stops);
  }
}

/** Alpha of whatever casts the shadow, multiplied into the shadow's color. */
const shadowColor = (shadow: Shadow, source: Color | Gradient | null, alpha: number) =>
  fade(shadow.color, alpha * (source instanceof Color ? clamp(0, 1, source.a) : 1));

export class Rect extends Shape {
  protected cornerRadius(): number {
    if (this.cells.radiusTopLeft === undefined) return 0;
    // DLR1 has one radius per box.
    let radius = 0;
    for (const part of SPACINGS.radius) radius = Math.max(radius, this.prop(part));
    return Math.min(radius, this.w / 2, this.h / 2);
  }
  protected paint(a: number, b: number, c: number, d: number, e: number, f: number, alpha: number, shadow: Shadow | null): void {
    const fill: Color | Gradient | null = this.prop('fill');
    const stroke: Color | null = this.prop('stroke');
    const lineWidth = this.strokeWidth();
    if (fill === null && !(lineWidth > 0)) return;
    if (!(this.w > 0 && this.h > 0)) return;
    const turned = b !== 0 || c !== 0;
    if (turned) {
      a = d = pushTurned(a, b, c, d, e, f, alpha);
      alpha = 1;
    }
    const sx = Math.abs(a);
    const sy = Math.abs(d);
    const scale = Math.sqrt(sx * sy);
    const w = this.w * sx;
    const h = this.h * sy;
    const x = e - w / 2;
    const y = f - h / 2;
    const radius = this.cornerRadius() * scale;
    const line = lineWidth * scale;
    const half = line / 2;
    // Strokes are centered on the edge, while DLR1 borders are inside the box.
    const outer = radius > 0 ? radius + half : 0;

    const drawStroke = (cast: Shadow | null) => {
      const color = fade(stroke, alpha);
      if (!(line > 0) || color % 256 === 0) return;
      const dash = this.writeDash(scale);
      if (dash > 0 || cast) {
        const outline = roundedRect(x, y, w, h, radius);
        native.points.set(outline);
        native.path(
          PATH_CLOSED, CAPS[this.prop('lineCap')], JOINS[this.prop('lineJoin')], dash, 0, color, line, 0,
          cast ? cast.blur : 0, cast ? cast.dx : 0, cast ? cast.dy : 0, cast ? shadowColor(cast, stroke, alpha) : 0, outline.length / 2,
        );
      } else {
        native.strokeRect(x - half, y - half, w + line, h + line, outer, line, color);
      }
    };
    const drawFill = () => {
      if (fill === null) return;
      const casts = shadow !== null && (fill instanceof Gradient || fill.a > 0);
      if (casts && fill instanceof Color && fill.a < 1) {
        // The shadow shows through a translucent box; a box shadow would be cut out there.
        const outline = roundedRect(x, y, w, h, radius);
        native.points.set(outline);
        native.path(PATH_CLOSED, 0, 0, 0, fade(fill, alpha), 0, 0, 0, shadow!.blur, shadow!.dx, shadow!.dy, shadowColor(shadow!, fill, alpha), outline.length / 2);
        return;
      }
      if (casts) native.boxShadow(x - half, y - half, w + line, h + line, outer, shadow!.dx, shadow!.dy, shadow!.blur, 0, shadowColor(shadow!, fill, alpha));
      this.fillBox(fill, x, y, w, h, radius, false, scale, alpha);
    };
    const strokeCasts = fill === null || (fill instanceof Color && fill.a === 0) ? shadow : null;
    if (this.prop('strokeFirst')) {
      drawStroke(strokeCasts);
      drawFill();
    } else {
      drawFill();
      drawStroke(strokeCasts);
    }
    if (turned) native.popLayer();
  }
}

// ---- Images and videos -----------------------------------------------------

const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(message);
}

const imageSizes = new Map<string, number[]>();
function imageSize(path: string): number[] {
  let size = imageSizes.get(path);
  if (!size) imageSizes.set(path, (size = probeImage(path)));
  return size;
}

interface VideoInfo {
  size: number[];
  /** Seconds, or 0 when unknown. */
  duration: number;
  /** False only when the file is known to have no audio track. */
  sound: boolean;
}
const videoInfos = new Map<string, VideoInfo>();
function videoInfo(path: string): VideoInfo {
  let info = videoInfos.get(path);
  if (!info) {
    const [width, height, duration, sound] = probeVideo(path) ?? [0, 0, 0, 1];
    videoInfos.set(path, (info = { size: [width, height], duration, sound: sound !== 0 }));
  }
  return info;
}

/** A rectangle filled with a picture. The fill and stroke are drawn below it, as in Motion Canvas. */
abstract class Media extends Rect {
  /** Pixel size of the file. */
  protected abstract fileSize(path: string): number[];
  protected abstract drawMedia(x: number, y: number, w: number, h: number, radius: number, opacity: number, path: string): void;

  protected path(): string | null {
    const src = this.prop('src');
    if (src === null || src === undefined || src === '') return null;
    if (typeof src !== 'string') throw new Error(`"src" has to be the path of a file, not ${String(src)}`);
    if (/^(https?|data|blob):/i.test(src)) throw new Error(`Only local files can be drawn: import "${src.slice(0, 80)}" from the project instead`);
    return src;
  }
  naturalSize(): Vector2 { return new Vector2(this.intrinsicSize()); }
  intrinsicSize(): [number, number] {
    const path = this.path();
    if (path === null) return [0, 0];
    const [width, height] = this.fileSize(path);
    return [width, height];
  }
  prop(name: string): any {
    const value = super.prop(name);
    if (name !== 'ratio' || value || (this.prop('width') !== null && this.prop('height') !== null)) return value;
    const [width, height] = this.intrinsicSize();
    return width > 0 && height > 0 ? width / height : null;
  }

  protected isLayered(shadow: Shadow | null): boolean {
    return shadow !== null || this.prop('fill') !== null || this.strokeWidth() > 0;
  }
  protected paint(a: number, b: number, c: number, d: number, e: number, f: number, alpha: number, shadow: Shadow | null): void {
    const path = this.path();
    const own = clamp(0, 1, this.prop('alpha'));
    if (path === null || !(own > 0) || !(this.w > 0 && this.h > 0)) {
      super.paint(a, b, c, d, e, f, alpha, shadow);
      return;
    }
    if (!this.prop('smoothing')) warnOnce('smoothing={false} is not supported by the native renderer: images are always smoothed');
    const turned = b !== 0 || c !== 0 || a < 0 || d < 0;
    if (turned) {
      a = d = pushTurned(a, b, c, d, e, f, alpha);
      alpha = 1;
    }
    const scale = Math.sqrt(a * d);
    const w = this.w * a;
    const h = this.h * d;
    const x = e - w / 2;
    const y = f - h / 2;
    const radius = this.cornerRadius() * scale;
    if (shadow) {
      // The box casts the shadow, whatever is transparent in the picture.
      const line = this.strokeWidth() * scale;
      const color = fade(shadow.color, alpha * (this.prop('fill') === null ? own : 1));
      native.boxShadow(x - line / 2, y - line / 2, w + line, h + line, radius > 0 ? radius + line / 2 : 0, shadow.dx, shadow.dy, shadow.blur, 0, color);
    }
    super.paint(a, 0, 0, d, e, f, alpha, null);
    this.drawMedia(x, y, w, h, radius, alpha * own, path);
    if (turned) native.popLayer();
  }
}

export class Img extends Media {
  protected fileSize(path: string): number[] { return imageSize(path); }
  protected drawMedia(x: number, y: number, w: number, h: number, radius: number, opacity: number, path: string): void {
    native.drawImage(x, y, w, h, radius, FIT_FILL, opacity, path);
  }
}

/** What a playing video sounds like during one frame. */
export interface Sound {
  path: string;
  /** Position in seconds, which keeps counting when the video loops or has ended. */
  position: number;
  loop: boolean;
  duration: number;
  volume: number;
}

export class Video extends Media {
  private active = false;
  /** Time without looping or stopping at the end: `base` plus the time since `baseFrame`. */
  private reached = 0;
  private base = 0;
  private baseFrame = 0;
  private rate = 1;

  constructor({ play, ...props }: any = {}) {
    super(props);
    if (unwrap(play)) this.play();
  }

  protected fileSize(path: string): number[] {
    const { size } = videoInfo(path);
    if (!(size[0] > 0 && size[1] > 0)) throw new Error(`Cannot read the size of the video "${path}": check the file, or set both width and height`);
    return size;
  }
  protected drawMedia(x: number, y: number, w: number, h: number, radius: number, opacity: number, path: string): void {
    native.drawVideo(x, y, w, h, radius, FIT_FILL, opacity, this.getCurrentTime(), path);
  }

  private clampTime(time: number): number {
    const duration = this.getDuration();
    if (!(duration > 0)) return Math.max(0, time);
    return this.prop('loop') ? ((time % duration) + duration) % duration : clamp(0, duration, time);
  }
  /** Length in seconds, or 0 when the file does not tell. */
  getDuration(): number {
    const path = this.path();
    return path === null ? 0 : videoInfo(path).duration;
  }
  getCurrentTime(): number { return this.clampTime(this.prop('time')); }
  isPlaying(): boolean { return this.active; }

  play(): void {
    // Such children are made when they are first drawn, and again after changes: they have no start time.
    if (spawning) throw new Error('Videos cannot be played from children that are given as a function');
    this.reached = this.base = this.getCurrentTime();
    this.baseFrame = useScene().frame;
    this.rate = this.prop('playbackRate');
    this.active = true;
    this.cell('time').write(this.reached);
    playingVideos.add(this);
  }
  pause(): void {
    this.active = false;
    this.cell('time').write(this.getCurrentTime());
    playingVideos.delete(this);
  }
  seek(time: number): void {
    this.cell('time').write(this.clampTime(time));
    if (this.active) this.play();
  }

  /** Moves a playing video on to the current frame. */
  advance(): void {
    const { frame, fps } = useScene();
    const rate = this.prop('playbackRate');
    if (rate !== this.rate) {
      this.base = this.reached;
      this.baseFrame = frame - 1;
      this.rate = rate;
    }
    // Counted from the start, so that rounding does not add up.
    this.reached = this.base + ((frame - this.baseFrame) * rate) / fps;
    this.cell('time').write(this.clampTime(this.reached));
  }
  /** What can be heard from the current frame to the next one. */
  sound(): Sound | null {
    const path = this.path();
    const volume = this.prop('volume');
    if (path === null || !(volume > 0) || !videoInfo(path).sound) return null;
    let root: Node = this;
    while (root.up) root = root.up;
    if (root !== useScene().view) return null;
    if (this.prop('playbackRate') !== 1) {
      warnOnce(`"${path}" is silent while its playbackRate is not 1: the native renderer cannot change the speed of sound`);
      return null;
    }
    return { path, position: this.reached, loop: !!this.prop('loop'), duration: videoInfo(path).duration, volume };
  }
}

export class Circle extends Shape {
  protected paint(a: number, b: number, c: number, d: number, e: number, f: number, alpha: number, shadow: Shadow | null): void {
    const fill: Color | Gradient | null = this.prop('fill');
    const stroke: Color | null = this.prop('stroke');
    const lineWidth = this.strokeWidth();
    if (fill === null && !(lineWidth > 0)) return;
    if (!(this.w > 0 && this.h > 0)) return;

    // As with canvas arcs: a full turn or more is an ellipse, and otherwise the
    // sweep wraps around in the drawing direction.
    let from = this.prop('startAngle');
    let sweep = this.prop('endAngle') - from;
    if (this.prop('counterclockwise')) {
      from += sweep;
      sweep = -sweep;
    }
    sweep = Math.abs(sweep) >= 360 ? 360 : ((sweep % 360) + 360) % 360;
    let closed = this.prop('closed');
    const begin = clamp(0, 1, this.prop('start'));
    const end = clamp(0, 1, this.prop('end'));
    if (begin !== 0 || end !== 1) {
      from += sweep * Math.min(begin, end);
      sweep *= Math.abs(end - begin);
      closed = false;
    }
    if (!(sweep > 0)) return;

    const scale = Math.sqrt(Math.abs(a * d - b * c));
    let rx = (this.w / 2) * Math.hypot(a, b);
    let ry = (this.h / 2) * Math.hypot(c, d);
    let turned = false;
    let mirrored = false;
    if ((b !== 0 || c !== 0) && Math.abs(rx - ry) > 1e-6) {
      pushTurned(a, b, c, d, e, f, alpha);
      alpha = 1;
      turned = true;
      rx = (this.w / 2) * scale;
      ry = (this.h / 2) * scale;
    } else {
      if (a * d - b * c < 0) {
        // Mirrored: angles run the other way.
        mirrored = true;
        from = Math.atan2(b, a) * RAD2DEG - from - sweep;
      } else if (b !== 0 || a < 0) {
        from += Math.atan2(b, a) * RAD2DEG;
      }
    }
    const to = from + sweep;
    const line = lineWidth * scale;
    const closing = closed ? 1 : 0;
    let cast = shadow;
    const drawFill = () => {
      if (fill === null) return;
      if (fill instanceof Gradient) {
        if (sweep < 360) throw new Error('Gradients on partial circles are not supported by the native renderer');
        this.fillBox(fill, e - rx, f - ry, 2 * rx, 2 * ry, 0, true, scale, alpha);
        return;
      }
      const color = fade(fill, alpha);
      if (color % 256 === 0) return;
      native.circleFill(
        e, f, rx, ry, from, to, closing, color,
        cast ? cast.blur : 0, cast ? cast.dx : 0, cast ? cast.dy : 0, cast ? shadowColor(cast, fill, alpha) : 0,
      );
      cast = null;
    };
    const drawStroke = () => {
      const color = fade(stroke, alpha);
      if (!(line > 0) || color % 256 === 0) return;
      const dash = this.writeDash(scale);
      const cap = CAPS[this.prop('lineCap')];
      const blur = cast ? cast.blur : 0;
      const dx = cast ? cast.dx : 0;
      const dy = cast ? cast.dy : 0;
      const glow = cast ? shadowColor(cast, stroke, alpha) : 0;
      if (dash > 0 && mirrored && !closed) {
        // Native arcs always run clockwise, but these dashes start at the other end.
        const whole = sweep === 360;
        const count = Math.min(1024, Math.ceil((sweep * DEG2RAD * Math.sqrt(Math.max(rx, ry, 1))) / 0.34) + 4);
        for (let i = 0; i <= count; i++) {
          const angle = (to - (sweep * i) / count) * DEG2RAD;
          native.points[2 * i] = e + rx * Math.cos(angle);
          native.points[2 * i + 1] = f + ry * Math.sin(angle);
        }
        native.path(whole ? PATH_CLOSED : 0, cap, JOINS.miter, dash, 0, color, line, 0, blur, dx, dy, glow, whole ? count : count + 1);
      } else {
        native.circleStroke(e, f, rx, ry, from, to, closing, cap, line, color, blur, dx, dy, glow, dash);
      }
      cast = null;
    };
    if (this.prop('strokeFirst')) {
      drawStroke();
      drawFill();
    } else {
      drawFill();
      drawStroke();
    }
    if (turned) native.popLayer();
  }
}

abstract class Curve extends Shape {
  /** The outline in local coordinates. */
  protected abstract polylines(): Polyline[];

  contentSize(): [number, number] {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const { points } of this.polylines()) {
      for (let i = 0; i < points.length; i += 2) {
        x0 = Math.min(x0, points[i]);
        x1 = Math.max(x1, points[i]);
        y0 = Math.min(y0, points[i + 1]);
        y1 = Math.max(y1, points[i + 1]);
      }
    }
    return x1 >= x0 ? [x1 - x0, y1 - y0] : [0, 0];
  }
  arcLength(): number {
    return this.polylines().reduce((sum, line) => sum + polylineLength(line.points, line.closed), 0);
  }
  getPointAtPercentage(value: number): { position: Vector2; tangent: Vector2; normal: Vector2 } {
    let left = clamp(0, 1, value) * this.arcLength();
    for (const { points, closed } of this.polylines()) {
      const length = polylineLength(points, closed);
      if (left > length) {
        left -= length;
        continue;
      }
      const part = trimPolyline(points, closed, 0, Math.max(left, 1e-6));
      const n = part.length;
      if (n < 4) break;
      const position = new Vector2(part[n - 2], part[n - 1]);
      const tangent = position.sub([part[n - 4], part[n - 3]]).normalized;
      return { position, tangent, normal: tangent.perpendicular };
    }
    return { position: Vector2.zero, tangent: Vector2.right, normal: Vector2.up };
  }

  protected paint(a: number, b: number, c: number, d: number, e: number, f: number, alpha: number, shadow: Shadow | null): void {
    const paint: Color | Gradient | null = this.prop('fill');
    if (paint instanceof Gradient) throw new Error('Gradients on lines and paths are not supported by the native renderer');
    const fill = fade(paint, alpha);
    const scale = Math.sqrt(Math.abs(a * d - b * c));
    const line = this.strokeWidth() * scale;
    const stroke = line > 0 ? fade(this.prop('stroke'), alpha) : 0;
    if (fill % 256 === 0 && stroke % 256 === 0) return;

    const begin = clamp(0, 1, this.prop('start'));
    const finish = clamp(0, 1, this.prop('end'));
    const startOffset = this.prop('startOffset');
    const endOffset = this.prop('endOffset');
    const trimmed = begin !== 0 || finish !== 1 || startOffset !== 0 || endOffset !== 0;
    const lines = this.polylines();
    const total = this.arcLength();
    let from = 0;
    let to = total;
    if (trimmed) {
      const usable = total - startOffset - endOffset;
      from = startOffset + usable * Math.min(begin, finish);
      to = startOffset + usable * Math.max(begin, finish);
    }
    if (!(to - from > 1e-6)) return;

    let flags = this.prop('strokeFirst') ? PATH_STROKE_FIRST : 0;
    let arrow = 0;
    if (stroke % 256 !== 0) {
      if (this.prop('startArrow')) flags |= PATH_START_ARROW;
      if (this.prop('endArrow')) flags |= PATH_END_ARROW;
      if (flags & (PATH_START_ARROW | PATH_END_ARROW)) arrow = Math.min(this.prop('arrowSize'), (to - from) / 2) * scale;
    }
    const cap = CAPS[this.prop('lineCap')];
    const join = JOINS[this.prop('lineJoin')];
    const dash = this.writeDash(scale);
    const source = fill % 256 !== 0 ? paint : this.prop('stroke');
    const target = native.points;
    let travelled = 0;
    for (const { points: whole, closed: loop } of lines) {
      let points = whole;
      let closed = loop;
      if (trimmed) {
        const length = polylineLength(whole, loop);
        const first = from - travelled;
        const last = to - travelled;
        travelled += length;
        if (last <= 0 || first >= length) continue;
        if (first > 0 || last < length) {
          points = trimPolyline(whole, loop, Math.max(0, first), Math.min(length, last));
          closed = false;
        }
      }
      if (points.length < 4) continue;
      if (points.length > target.length) throw new Error(`A path with ${points.length / 2} points is too long for the native renderer`);
      let valid = true;
      for (let i = 0; i < points.length; i += 2) {
        const x = points[i];
        const y = points[i + 1];
        valid &&= x - x === 0 && y - y === 0;
        target[i] = a * x + c * y + e;
        target[i + 1] = b * x + d * y + f;
      }
      if (!valid) continue;
      native.path(
        closed ? flags | PATH_CLOSED : flags, cap, join, dash, fill, stroke, line, arrow,
        shadow ? shadow.blur : 0, shadow ? shadow.dx : 0, shadow ? shadow.dy : 0, shadow ? shadowColor(shadow, source, alpha) : 0,
        points.length / 2,
      );
    }
  }
}

export class Line extends Curve {
  private outline: Polyline[] = [];
  private source: any = null;

  protected polylines(): Polyline[] {
    const raw: any[] | null = this.prop('points');
    const closed = !!this.prop('closed');
    if (this.source === raw && raw !== null && this.outline[0]?.closed === closed && !raw.some(isReactive)) return this.outline;
    if (raw === null) return [];
    const points: number[] = new Array(raw.length * 2);
    for (let i = 0; i < raw.length; i++) {
      const point = unwrap(raw[i]);
      if (Array.isArray(point)) {
        points[2 * i] = unwrap(point[0]);
        points[2 * i + 1] = unwrap(point[1]);
      } else {
        const { x, y } = toVector(point);
        points[2 * i] = x;
        points[2 * i + 1] = y;
      }
    }
    this.source = raw;
    return (this.outline = points.length > 0 ? [{ points, closed }] : []);
  }
  parsedPoints(): Vector2[] {
    const points = this.polylines()[0]?.points ?? [];
    return Array.from({ length: points.length / 2 }, (_, i) => new Vector2(points[2 * i], points[2 * i + 1]));
  }
}

export class Path extends Curve {
  protected polylines(): Polyline[] { return flattenPath(this.prop('data')); }
}

// ---- Text ------------------------------------------------------------------

export class Txt extends Shape {
  static b = (props: any) => new Txt({ ...props, fontWeight: 700 });
  static i = (props: any) => new Txt({ ...props, fontStyle: 'italic' });

  /** Mixed text and nested <Txt> children, when the text is not a plain string. */
  private parts: (string | Txt)[] | null = null;

  get isText() { return true; }

  protected inherited(name: string): any {
    return super.inherited(name);
  }
  prop(name: string): any {
    // Nested text takes all of its style from the text around it.
    if (this.up instanceof Txt && this.cells[name] === undefined && (FONT_PROPS.has(name) || name === 'fill' || name === 'stroke' || name === 'lineWidth')) {
      return this.up.prop(name);
    }
    return super.prop(name);
  }
  protected setChildren(raw: any): void {
    if (isReactive(raw)) {
      this.assign('text', raw);
      return;
    }
    const list = (Array.isArray(raw) ? raw.flat(Infinity) : [raw]).filter(
      item => typeof item === 'string' || typeof item === 'number' || item instanceof Txt,
    );
    if (list.length === 0) return;
    if (list.every(item => !(item instanceof Txt))) {
      this.assign('text', list.join(''));
      return;
    }
    this.parts = list.map(item => (item instanceof Txt ? item : String(item)));
    for (const part of this.parts) if (part instanceof Txt) part.up = this;
    touch();
  }
  assign(name: string, raw: any): void {
    if (name === 'text') this.parts = null;
    super.assign(name, raw);
  }
  value(name: string): any {
    return name === 'text' ? this.segments().map(segment => segment.text).join('') : super.value(name);
  }
  segments(): TextSegment[] {
    if (this.parts === null) return [{ node: this, text: this.prop('text') }];
    return this.parts.flatMap(part => (part instanceof Txt ? part.segments() : [{ node: this, text: part }]));
  }

  protected isLayered(shadow: Shadow | null): boolean {
    return super.isLayered(shadow) || this.parts !== null;
  }
  protected paint(a: number, b: number, c: number, d: number, e: number, f: number, alpha: number, shadow: Shadow | null): void {
    const turned = b !== 0 || c !== 0 || a <= 0 || Math.abs(a - d) > 1e-9 * Math.abs(a);
    if (turned) {
      // Several runs in one layer must not be faded twice, so the layer fades them.
      a = pushTurned(a, b, c, d, e, f, alpha);
      alpha = 1;
    }
    const align: string = this.prop('textAlign');
    const left = e - (this.w / 2) * a;
    const top = f - (this.h / 2) * a;
    for (const line of this.lines) {
      const slack = this.w - line.width;
      const indent = align === 'center' ? slack / 2 : align === 'right' || align === 'end' ? slack : 0;
      for (const run of line.runs) {
        const style = run.node as Txt;
        const fill: Color | Gradient | null = style.prop('fill');
        if (fill instanceof Gradient) throw new Error('Gradients on text are not supported by the native renderer');
        const width = style.strokeWidth() * a;
        const color = fade(fill, alpha);
        const stroke = width > 0 ? fade(style.prop('stroke'), alpha) : 0;
        if (color % 256 === 0 && stroke % 256 === 0) continue;
        native.text(
          left + (indent + run.x) * a, top + line.baseline * a, style.prop('fontSize') * a, style.prop('letterSpacing') * a,
          familyId(style.prop('fontFamily')), isItalic(style.prop('fontStyle')), style.prop('fontWeight'), color,
          stroke, stroke === 0 ? 0 : width, style.prop('strokeFirst') ? 1 : 0,
          shadow ? shadow.blur : 0, shadow ? shadow.dx : 0, shadow ? shadow.dy : 0,
          shadow ? shadowColor(shadow, color % 256 !== 0 ? fill : style.prop('stroke'), alpha) : 0,
          run.text,
        );
      }
    }
    if (turned) native.popLayer();
  }
}

// ---- Signals on nodes ------------------------------------------------------

function defineSignals(type: { prototype: Node }, names: string[]): void {
  for (const name of names) {
    Object.defineProperty(type.prototype, name, {
      configurable: true,
      get(this: Node) {
        return this.signal(name);
      },
    });
  }
}
const mediaOnly = new Set([...MEDIA_PROPS, ...VIDEO_PROPS, 'time']);
defineSignals(Node, Object.keys(DEFAULTS).filter(name => !mediaOnly.has(name)));
defineSignals(Node, [...Object.keys(VECTORS), ...Object.keys(SPACINGS), ...Object.keys(ANCHORS), 'absolutePosition']);
defineSignals(Img, MEDIA_PROPS);
defineSignals(Video, [...MEDIA_PROPS, ...VIDEO_PROPS]);

// ---- Scenes ----------------------------------------------------------------

export interface SceneDescription {
  runner: (view: any) => Generator<any, any, any>;
}

export function makeScene2D(first: any, second?: any): SceneDescription {
  return { runner: second ?? first };
}

/**
 * The root node: canvas-sized, with its origin in the middle of the canvas. As in
 * Motion Canvas it is a rectangle, so its fill covers the project's background.
 */
export function createView(width: number, height: number): Rect {
  return new Rect({ width, height, x: width / 2, y: height / 2 });
}
