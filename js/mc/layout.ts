// Flexbox for `layout` nodes, and line layout for text. Boxes are border boxes;
// a node's position is its center relative to the center of its parent.
import { currentVersion } from './core';
import { findFamily, fontMetrics, measureText } from './dlr1';

export interface LayoutBox {
  /** Own property value or the property's default; fonts are inherited. */
  prop(name: string): any;
  isLayout: boolean;
  isText: boolean;
  kids(): LayoutBox[];
  up: LayoutBox | null;
  /** Size of the content for nodes that measure themselves (lines and paths). */
  contentSize?(): [number, number];
  /** Size when neither width nor height is set (images and videos). */
  intrinsicSize?(): [number, number];
  segments?(): TextSegment[];
  // Results
  w: number;
  h: number;
  cx: number;
  cy: number;
  lines: TextLine[];
  solved: number;
}

export interface TextSegment {
  node: LayoutBox;
  text: string;
}
export interface TextRun {
  node: LayoutBox;
  text: string;
  x: number;
  width: number;
}
export interface TextLine {
  runs: TextRun[];
  width: number;
  /** Distance from the top of the text box to the baseline. */
  baseline: number;
}

// ---- Text ------------------------------------------------------------------

const families = new Map<string, number>();

const BUILT_IN = /mono|menlo|courier|consolas|stix|katex|georgia|times|cambria|serif|^inter$/i;

/** The first registered custom font in the list, unless a built-in family comes before it. */
function customFamily(css: string): number {
  for (const part of css.split(',')) {
    const name = part.trim().replace(/^(['"])(.*)\1$/, '$2');
    const id = findFamily(name);
    if (id >= 0 || BUILT_IN.test(name)) return id;
  }
  return -1;
}

/** 0 = sans, 1 = mono, 2 = math serif, 3 and up = custom fonts. */
export function familyId(css: string): number {
  let id = families.get(css);
  if (id === undefined) {
    const names = css.toLowerCase();
    const custom = customFamily(css);
    id = custom >= 0
      ? custom
      : /mono|menlo|courier|consolas/.test(names)
      ? 1
      : /stix|katex|georgia|times|cambria|(^|[^-])\bserif/.test(names.replace(/sans-serif/g, ''))
        ? 2
        : 0;
    families.set(css, id);
  }
  return id;
}

export const isItalic = (style: string) => (style === 'italic' || style.startsWith('oblique') ? 1 : 0);

/** Resolves `24`, `'120%'` or `null` (auto, NaN). */
function resolveLength(value: any, full: number): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.endsWith('%')) return (parseFloat(value) / 100) * full;
  return NaN;
}

export const lineHeightOf = (node: LayoutBox, size: number) => {
  const height = resolveLength(node.prop('lineHeight'), size);
  return height === height ? height : size * 1.2;
};

/** `devicePixelRatio` of the screens that scenes are made on: 2 on every current Mac. */
const DEVICE_PIXELS = 2;
/** Rounds halves up, also those that a font size only just misses. */
const roundUp = (value: number) => Math.floor(value + 0.5 + 1e-6);

const metricsCache = new Map<number, number[]>();
/** Families and metrics can change when fonts are registered. */
export const forgetFonts = () => {
  families.clear();
  metricsCache.clear();
};

function metrics(family: number, italic: number, weight: number): number[] {
  const key = weight * 512 + family * 2 + italic;
  let value = metricsCache.get(key);
  if (!value) metricsCache.set(key, (value = fontMetrics(family, italic, weight)));
  return value;
}

function layoutText(node: LayoutBox): void {
  const wrap = node.prop('textWrap');
  const lines: TextLine[] = [{ runs: [], width: 0, baseline: 0 }];
  const segments = node.segments!();
  const last = segments[segments.length - 1];
  for (const segment of segments) {
    const { node: style, text } = segment;
    // Line breaks always count; other whitespace collapses as in HTML.
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) lines.push({ runs: [], width: 0, baseline: 0 });
      const line = lines[lines.length - 1];
      let part = parts[i];
      if (wrap !== 'pre') {
        if (/[\t\r\f]|  |^ | $/.test(part)) part = part.replace(/[ \t\r\f]+/g, ' ');
        if (line.runs.length === 0 && part[0] === ' ') part = part.slice(1);
        if ((i < parts.length - 1 || segment === last) && part.endsWith(' ')) part = part.slice(0, -1);
      }
      if (part === '') continue;
      const spacing = style.prop('letterSpacing');
      let width = measureText(part, familyId(style.prop('fontFamily')), isItalic(style.prop('fontStyle')), style.prop('fontWeight'), style.prop('fontSize'));
      if (spacing !== 0) width += spacing * [...part].length;
      line.runs.push({ node: style, text: part, x: line.width, width });
      line.width += width;
    }
  }
  const size = node.prop('fontSize');
  const height = lineHeightOf(node, size);
  const [ascent, descent] = metrics(familyId(node.prop('fontFamily')), isItalic(node.prop('fontStyle')), node.prop('fontWeight'));
  // The box of the text comes from the DOM, which rounds the font's extent and its place in the line
  // to device pixels. The canvas then puts the baseline a rounded ascent below the top of that box.
  const extent = roundUp(ascent * size * DEVICE_PIXELS) + roundUp(descent * size * DEVICE_PIXELS);
  const line = Math.floor(height * DEVICE_PIXELS * 64) / 64;
  const first = Math.floor((line - extent) / 2) / DEVICE_PIXELS + roundUp(ascent * size);
  let widest = 0;
  for (let i = 0; i < lines.length; i++) {
    lines[i].baseline = i * height + first;
    widest = Math.max(widest, lines[i].width);
  }
  node.lines = lines;
  node.w = widest;
  node.h = lines.length === 1 && lines[0].runs.length === 0 ? 0 : lines.length * height;
}

// ---- Flexbox ---------------------------------------------------------------

/** Whether children of `node` are placed by its layout. */
export function layoutEnabled(node: LayoutBox | null): boolean {
  for (; node; node = node.up) {
    if (!node.isLayout) continue;
    const mode = node.prop('layout');
    if (mode !== null) return !!mode;
  }
  return false;
}

export function parentLayout(node: LayoutBox): LayoutBox | null {
  let up = node.up;
  while (up && !up.isLayout) up = up.up;
  return up;
}

function flowChildren(node: LayoutBox, out: LayoutBox[]): LayoutBox[] {
  for (const kid of node.kids()) {
    // Plain nodes do not take part in the layout, but their children do.
    if (!kid.isLayout) flowChildren(kid, out);
    else if (kid.prop('layout') !== false) out.push(kid);
  }
  return out;
}

const clampSize = (value: number, min: number, max: number) => Math.max(max === max ? Math.min(value, max) : value, min === min ? min : 0);

/** Computes the size of `node` and everything inside it. NaN means auto. */
function solve(node: LayoutBox, enabled: boolean, fullW: number, fullH: number, forceW: number, forceH: number): void {
  let w = forceW === forceW ? forceW : resolveLength(node.prop('width'), fullW);
  let h = forceH === forceH ? forceH : resolveLength(node.prop('height'), fullH);
  if (node.intrinsicSize && w !== w && h !== h) [w, h] = node.intrinsicSize();
  const ratio = node.prop('ratio');
  if (ratio) {
    if (w !== w && h === h) w = h * ratio;
    else if (h !== h && w === w) h = w / ratio;
  }

  if (node.isText || node.contentSize) {
    if (node.isText) layoutText(node);
    else [node.w, node.h] = node.contentSize!();
    if (w === w) node.w = w;
    if (h === h) node.h = h;
    if (enabled) limit(node, fullW, fullH);
    return;
  }
  const padL = node.prop('paddingLeft');
  const padR = node.prop('paddingRight');
  const padT = node.prop('paddingTop');
  const padB = node.prop('paddingBottom');
  const kids = enabled ? flowChildren(node, []) : [];
  if (kids.length === 0) {
    node.w = w === w ? w : padL + padR;
    node.h = h === h ? h : padT + padB;
    if (enabled) limit(node, fullW, fullH);
    return;
  }

  const direction: string = node.prop('direction');
  const row = direction.startsWith('row');
  const reverse = direction.endsWith('reverse');
  if (node.prop('wrap') !== 'nowrap') throw new Error('Flex wrapping is not supported by the native renderer');
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const gap = resolveLength(node.prop(row ? 'columnGap' : 'rowGap'), row ? innerW : innerH) || 0;
  const alignItems: string = node.prop('alignItems');

  const n = kids.length;
  const main: number[] = new Array(n);
  const cross: number[] = new Array(n);
  const before = row ? 'marginLeft' : 'marginTop';
  const after = row ? 'marginRight' : 'marginBottom';
  const crossBefore = row ? 'marginTop' : 'marginLeft';
  const crossAfter = row ? 'marginBottom' : 'marginRight';
  let used = gap * (n - 1);
  let content = 0;
  for (let i = 0; i < n; i++) {
    const kid = kids[i];
    const basis = resolveLength(kid.prop('basis'), row ? innerW : innerH);
    solve(kid, true, innerW, innerH, row ? basis : NaN, row ? NaN : basis);
    main[i] = row ? kid.w : kid.h;
    cross[i] = row ? kid.h : kid.w;
    used += main[i] + kid.prop(before) + kid.prop(after);
    content = Math.max(content, cross[i] + kid.prop(crossBefore) + kid.prop(crossAfter));
  }
  if (w !== w) w = (row ? used : content) + padL + padR;
  if (h !== h) h = (row ? content : used) + padT + padB;
  node.w = w;
  node.h = h;
  limit(node, fullW, fullH);
  const mainSize = row ? node.w - padL - padR : node.h - padT - padB;
  const crossSize = row ? node.h - padT - padB : node.w - padL - padR;

  let free = mainSize - used;
  if (free > 1e-9 || free < -1e-9) {
    let weight = 0;
    const share = kids.map((kid, i) => {
      // Fixed sizes, text and media never shrink below their content.
      const fixed = kid.isText || !!kid.intrinsicSize || kid.prop(row ? 'width' : 'height') !== null;
      const value = free > 0 ? kid.prop('grow') : fixed ? 0 : kid.prop('shrink') * main[i];
      weight += value;
      return value;
    });
    if (weight > 0) {
      const spread = free > 0 ? free / Math.max(1, weight) : free / weight;
      for (let i = 0; i < n; i++) {
        const next = Math.max(0, main[i] + spread * share[i]);
        free -= next - main[i];
        main[i] = next;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const kid = kids[i];
    const own: string = kid.prop('alignSelf');
    const align = own === 'auto' ? alignItems : own;
    const crossAuto = kid.prop(row ? 'height' : 'width') === null && !kid.prop('ratio');
    const outer = crossSize - kid.prop(crossBefore) - kid.prop(crossAfter);
    const stretched = (align === 'stretch' || align === 'normal') && crossAuto && !kid.contentSize;
    const mainNow = row ? kid.w : kid.h;
    if ((stretched && Math.abs(outer - cross[i]) > 1e-9) || Math.abs(mainNow - main[i]) > 1e-9) {
      const forced = stretched ? outer : cross[i];
      solve(kid, true, innerW, innerH, row ? main[i] : forced, row ? forced : main[i]);
      cross[i] = row ? kid.h : kid.w;
    }
    const slack = outer - cross[i];
    const at = align === 'center' ? slack / 2 : align === 'end' || align === 'flex-end' ? slack : 0;
    const start = kid.prop(crossBefore) + at;
    if (row) kid.cy = padT + start + kid.h / 2 - node.h / 2;
    else kid.cx = padL + start + kid.w / 2 - node.w / 2;
  }
  if (alignItems === 'baseline' && row) alignBaselines(kids, node, padT);

  const justify: string = node.prop('justifyContent');
  let cursor = 0;
  let between = gap;
  if (justify === 'center') cursor = free / 2;
  else if (justify === 'end' || justify === 'flex-end') cursor = free;
  else if (free > 0 && justify === 'space-between' && n > 1) between += free / (n - 1);
  else if (free > 0 && justify === 'space-around') {
    between += free / n;
    cursor = free / n / 2;
  } else if (free > 0 && justify === 'space-evenly') {
    between += free / (n + 1);
    cursor = free / (n + 1);
  }
  for (let i = 0; i < n; i++) {
    const kid = kids[reverse ? n - 1 - i : i];
    const size = row ? kid.w : kid.h;
    // A reversed axis starts at the far edge.
    const near = kid.prop(before);
    const at = cursor + near + size / 2;
    if (row) kid.cx = padL + at - node.w / 2;
    else kid.cy = padT + at - node.h / 2;
    cursor += near + size + kid.prop(after) + between;
  }
}

function alignBaselines(kids: LayoutBox[], node: LayoutBox, padT: number): void {
  const baselineOf = (kid: LayoutBox) => (kid.isText && kid.lines.length > 0 ? kid.lines[0].baseline : kid.h);
  const line = Math.max(...kids.map(baselineOf));
  for (const kid of kids) kid.cy = padT + line - baselineOf(kid) + kid.h / 2 - node.h / 2;
}

function limit(node: LayoutBox, fullW: number, fullH: number): void {
  node.w = clampSize(node.w, resolveLength(node.prop('minWidth'), fullW), resolveLength(node.prop('maxWidth'), fullW));
  node.h = clampSize(node.h, resolveLength(node.prop('minHeight'), fullH), resolveLength(node.prop('maxHeight'), fullH));
}

/** Lays out a node that is not placed by its parent, at most once per version. */
export function solveRoot(node: LayoutBox, enabled: boolean): void {
  const version = currentVersion();
  if (node.solved === version) return;
  const parent = typeof node.prop('width') === 'string' || typeof node.prop('height') === 'string' ? parentLayout(node) : null;
  solve(node, enabled, parent ? parent.w : NaN, parent ? parent.h : NaN, NaN, NaN);
  node.solved = version;
}

/** Brings the size of `node` up to date. Returns whether its parent places it. */
export function ensureLayout(node: LayoutBox): boolean {
  const enabled = layoutEnabled(node);
  const parent = parentLayout(node);
  if (enabled && parent && layoutEnabled(parent)) {
    ensureLayout(parent);
    return true;
  }
  solveRoot(node, enabled);
  return false;
}
