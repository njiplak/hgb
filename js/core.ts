// Element model, contexts and the tree walker that turns a component tree into
// SIR1 nodes. Every frame is rendered from scratch: there is no reconciler, so
// output depends only on (composition, props, frame).
import { applyDefaults, applyStyle, inherited, native, NORMAL_LINE_HEIGHT } from "./style";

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
  const inh = inherited;
  if (native.text(parentIdx, text, trim, inh.color, inh.fontSize, inh.fontWeight, inh.lineHeight) >= 0) {
    hasPrevious = true;
    previousIsInline = true;
  }
}

const IGNORED_TAGS = new Set(["style", "script", "title", "meta", "link"]);
const TAGS = new Set(
  ("div span p h1 h2 h3 h4 h5 h6 strong b section article header footer main aside nav " +
    "figure figcaption address label").split(" "),
);

function walkHost(tag: string, props: any): void {
  if (!drawing) return walk(props.children);
  if (!TAGS.has(tag)) {
    if (IGNORED_TAGS.has(tag)) throw new Error(`<${tag}> is not supported; use inline styles`);
    throw new Error(`Unsupported element <${tag}>: only text and box elements can be rendered`);
  }
  if (props.className) throw new Error(`className is not supported on <${tag}>; use inline styles`);
  if (props.dangerouslySetInnerHTML) throw new Error("dangerouslySetInnerHTML is not supported");

  const inh = inherited;
  const { color, fontSize, fontWeight, lineHeight, lineHeightPx } = inh;
  applyDefaults(tag);
  const display = applyStyle(tag, props.style);
  if (display === 3) {
    inh.color = color;
    inh.fontSize = fontSize;
    inh.fontWeight = fontWeight;
    inh.lineHeight = lineHeight;
    inh.lineHeightPx = lineHeightPx;
    native.reset();
    return;
  }
  const isInline = display === 2;

  // Text before this element still belongs to the parent, so it must be written
  // with the parent's inherited typography.
  if (pendingText !== "") {
    const c = inh.color, s = inh.fontSize, w = inh.fontWeight, l = inh.lineHeight;
    inh.color = color;
    inh.fontSize = fontSize;
    inh.fontWeight = fontWeight;
    inh.lineHeight = lineHeight;
    flushText(isInline);
    inh.color = c;
    inh.fontSize = s;
    inh.fontWeight = w;
    inh.lineHeight = l;
  }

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
  hasPrevious = true;
  previousIsInline = isInline;
  inh.color = color;
  inh.fontSize = fontSize;
  inh.fontWeight = fontWeight;
  inh.lineHeight = lineHeight;
  inh.lineHeightPx = lineHeightPx;
}

export function walk(node: any): void {
  if (node === null || node === undefined) return;
  switch (typeof node) {
    case "boolean":
      return;
    case "string":
    case "number":
    case "bigint":
      pendingText += node;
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
  inherited.color = 0x000000ff;
  inherited.fontSize = 16;
  inherited.fontWeight = 400;
  inherited.lineHeight = NORMAL_LINE_HEIGHT;
  inherited.lineHeightPx = -1;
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

export function collectTree(node: any): void {
  resetWalker();
  drawing = false;
  walk(node);
}
