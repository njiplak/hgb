// Element model, contexts and the tree walker that turns a component tree into
// SIR1 nodes. Every frame is rendered from scratch: there is no reconciler, so
// output depends only on (composition, props, frame).
import { localPath } from "./fonts";
import { probeImage, probeMedia } from "./probe";
import {
  applyDefaults, applyStyle, inherited, native, pxHeight, pxWidth, resetTypography, restoreTypography, saveTypography,
  setNaturalSize, viewport,
} from "./style";
import { drawElement, drawSvg, isPaintProperty, parseViewBox } from "./svg";

export const ELEMENT = Symbol.for("sir.element");
export const Fragment = Symbol.for("sir.fragment");
const CONTEXT = Symbol.for("sir.context");
const CONSUMER = Symbol.for("sir.consumer");

export type Element = { $$typeof: symbol; type: any; props: any; key: string | null };
export type Context<T> = {
  $$typeof: symbol;
  current: T;
  Provider: Context<T>;
  Consumer: { $$typeof: symbol; context: Context<T> };
  displayName?: string;
};

export function createContext<T>(value: T): Context<T> {
  const context = { $$typeof: CONTEXT, current: value } as Context<T>;
  context.Provider = context;
  context.Consumer = { $$typeof: CONSUMER, context };
  return context;
}

// Text is buffered so adjacent strings/numbers become one Text node, even when
// they come from different components or fragments.
let parentIdx = -1;
let parentIsFlex = false;
let pendingText = "";
let hasPrevious = false;
let previousIsInline = false;
// While collecting <Composition>s from the root there is nothing to draw.
let drawing = false;
let insideSvg = false;

const TRIM_LEFT = 1;
const TRIM_RIGHT = 2;

function flushText(nextIsInline: boolean): void {
  if (pendingText === "") return;
  const text = pendingText;
  pendingText = "";
  let trim = 0;
  if (parentIsFlex) trim = TRIM_LEFT | TRIM_RIGHT;
  else {
    if (!(hasPrevious && previousIsInline)) trim |= TRIM_LEFT;
    if (!nextIsInline) trim |= TRIM_RIGHT;
  }
  const { color, fontSize, fontWeight, lineHeight, fontFamily, fontStyle } = inherited;
  if (native.text(parentIdx, text, trim, color, fontSize, fontWeight, lineHeight, fontFamily, fontStyle) >= 0) {
    hasPrevious = true;
    previousIsInline = true;
  }
}

const IGNORED_TAGS = new Set(["style", "script", "title", "meta", "link"]);
const TAGS = new Set(
  ("div span p h1 h2 h3 h4 h5 h6 strong b section article header footer main aside nav " +
    "figure figcaption address label").split(" "),
);
/** What <Video> and <OffthreadVideo> turn into; not a name that JSX can produce. */
export const VIDEO_TAG = "@video";
const REPLACED_TAGS = new Set(["img", "svg", VIDEO_TAG]);

function checkTag(tag: string, props: any): void {
  if (!TAGS.has(tag) && !REPLACED_TAGS.has(tag)) {
    if (IGNORED_TAGS.has(tag)) throw new Error(`<${tag}> is not supported; use inline styles`);
    if (tag === "video" || tag === "audio") {
      throw new Error(`<${tag}> is not supported; use <${tag === "video" ? "OffthreadVideo" : "Audio"}> from remotion`);
    }
    throw new Error(`Unsupported element <${tag}>: only text, boxes, images, videos and inline SVG can be rendered`);
  }
  const name = tag === VIDEO_TAG ? "Video" : tag;
  if (props.className) throw new Error(`className is not supported on <${name}>; use inline styles`);
  if (props.dangerouslySetInnerHTML) throw new Error("dangerouslySetInnerHTML is not supported");
}

// `width` and `height` attributes are weaker than the style. A bare number is in px.
function sizeAttribute(value: any): any {
  return typeof value === "string" && /^\s*\d+(\.\d*)?\s*$/.test(value) ? +value : value;
}

function replacedStyle(tag: string, props: any): any {
  const style: any = {};
  if (props.width !== undefined) style.width = sizeAttribute(props.width);
  if (props.height !== undefined) style.height = sizeAttribute(props.height);
  if (tag !== "svg") return Object.assign(style, props.style);
  for (const name of ["color", "opacity"]) if (props[name] !== undefined) style[name] = props[name];
  for (const name in props.style) if (!isPaintProperty(name)) style[name] = props.style[name];
  if (!props.viewBox) {
    // The default size of replaced elements; there is no aspect ratio to derive the other side from.
    style.width ??= 300;
    style.height ??= 150;
  } else if (style.width === undefined && style.height === undefined) {
    style.width = "100%"; // with nothing but a view box, as wide as the container
  }
  return style;
}

// Writes the node of an element without children, whose style is already in the slots.
function writeReplaced(tag: string, props: any): number {
  const fixed = pxWidth() > 0 && pxHeight() > 0;
  if (tag === "img") {
    const path = localPath(props.src, "<Img>");
    if (!fixed) {
      const size = probeImage(path);
      if (size === undefined) throw new Error(`<Img>: cannot read the size of ${path}`);
      setNaturalSize(size[0], size[1]);
    } else setNaturalSize(0, 0);
    return native.image(parentIdx, path);
  }
  if (tag === VIDEO_TAG) {
    const { path, time, muted, volume } = props;
    if (!fixed) {
      const info = probeMedia(path);
      if (!info || !(info.width > 0 && info.height > 0)) throw new Error(`<Video>: cannot read the size of ${path}`);
      setNaturalSize(info.width, info.height);
    } else setNaturalSize(0, 0);
    return native.video(parentIdx, path, time, muted, volume);
  }
  const ratio = props.preserveAspectRatio;
  if (ratio !== undefined && !/^\s*xMidYMid(\s+meet)?\s*$/.test(ratio)) {
    throw new Error(`<svg>: preserveAspectRatio="${ratio}" is not supported`);
  }
  const box = parseViewBox(props.viewBox);
  const clip = (props.style?.overflow ?? props.overflow) !== "visible";
  // Styles of the root that its shapes inherit.
  const own = props.style ? { ...props, ...props.style } : props;
  let w = pxWidth(), h = pxHeight();
  if (box !== null) {
    w ||= (h * box[2]) / box[3];
    h ||= (w * box[3]) / box[2];
  }
  insideSvg = true;
  let bytes: Uint8Array;
  try {
    bytes = drawSvg(own, box, w, h, Math.max(viewport.width, viewport.height), clip, walk);
  } finally {
    insideSvg = false;
  }
  if (box !== null) setNaturalSize(box[2], box[3]);
  else setNaturalSize(300, 150);
  const [x, y, width, height] = box ?? [0, 0, 0, 0];
  return native.svg(parentIdx, x, y, width, height, bytes);
}

function walkHost(tag: string, props: any): void {
  if (!drawing) return walk(props.children);
  if (insideSvg) return drawElement(tag, props, walk);
  checkTag(tag, props);
  const replaced = REPLACED_TAGS.has(tag);
  const style = replaced ? replacedStyle(tag, props) : props.style;

  const outer = saveTypography();
  applyDefaults(tag);
  const display = applyStyle(tag, style);
  if (display === 3) {
    restoreTypography(outer);
    native.reset();
    return;
  }
  const isInline = display === 2;

  // Text before this element still belongs to the parent, so it must be written
  // with the parent's inherited typography.
  if (pendingText !== "") {
    const own = inherited;
    restoreTypography(outer);
    flushText(isInline);
    restoreTypography(own);
  }

  if (replaced) {
    writeReplaced(tag, props);
  } else {
    const savedParent = parentIdx;
    const savedFlex = parentIsFlex;
    parentIdx = native.box(savedParent);
    parentIsFlex = display === 1;
    hasPrevious = false;
    previousIsInline = false;
    walk(props.children);
    flushText(false);
    parentIdx = savedParent;
    parentIsFlex = savedFlex;
  }
  hasPrevious = true;
  previousIsInline = isInline;
  restoreTypography(outer);
}

export function walk(node: any): void {
  if (node === null || node === undefined) return;
  switch (typeof node) {
    case "boolean":
      return;
    case "string":
    case "number":
    case "bigint":
      if (drawing && !insideSvg) pendingText += node;
      return;
    case "object":
      break;
    default:
      throw new Error(`A ${typeof node} is not a valid child`);
  }
  if (node.$$typeof === ELEMENT) {
    const { type, props } = node;
    if (typeof type === "string") return walkHost(type, props);
    if (typeof type === "function") {
      if (type.prototype !== undefined && type.prototype.isReactComponent) {
        return walk(new type(props).render());
      }
      return walk(type(props));
    }
    if (type === Fragment) return walk(props.children);
    if (type !== null && typeof type === "object") {
      if (type.$$typeof === CONTEXT) {
        const saved = type.current;
        type.current = props.value;
        try {
          walk(props.children);
        } finally {
          type.current = saved;
        }
        return;
      }
      if (type.$$typeof === CONSUMER) return walk(props.children(type.context.current));
    }
    throw new Error(`Invalid element type: ${String(type)} (is an import undefined?)`);
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walk(node[i]);
    return;
  }
  if (typeof node[Symbol.iterator] === "function") {
    for (const child of node) walk(child);
    return;
  }
  if (typeof node.then === "function") throw new Error("Async components are not supported");
  throw new Error("Objects are not valid as a child");
}

function resetWalker(): void {
  parentIdx = -1;
  parentIsFlex = false;
  pendingText = "";
  hasPrevious = false;
  previousIsInline = false;
  insideSvg = false;
  resetTypography();
}

// Node 0 is always a transparent canvas-sized flex column, so percentages,
// `flex: 1` and absolute children at the top level have a definite container.
export function drawTree(node: any, width: number, height: number): void {
  resetWalker();
  drawing = true;
  native.begin(width, height);
  walk({
    $$typeof: ELEMENT,
    type: "div",
    key: null,
    props: {
      style: { position: "relative", display: "flex", flexDirection: "column", width, height },
      children: node,
    },
  });
}

/** Runs the components without drawing anything. */
export function collectTree(node: any): void {
  resetWalker();
  drawing = false;
  walk(node);
}
