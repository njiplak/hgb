// Clean-room implementation of the Remotion API used by compositions, written
// from the public documentation. Also installs the entry points that
// csrc/qjs_bridge.c calls (globalThis.__sirHost).
import { collectTree, drawTree, ELEMENT } from "./core";
import { customFaces, setRendering } from "./fonts";
import { collectAudio } from "./media";
import { setViewport } from "./style";
import { type Timeline, timeline, TimelineContext, type VideoConfig } from "./timeline";

export { Easing, interpolate, measureSpring, spring } from "./animation";
export type { SpringConfig } from "./animation";
export { Audio, Img, OffthreadVideo, Video } from "./media";
export type { VideoConfig } from "./timeline";

const element = (type: any, props: any) => ({ $$typeof: ELEMENT, type, props, key: null });

// ---- Timeline --------------------------------------------------------------

export const useCurrentFrame = (): number => timeline("useCurrentFrame()").frame;
export const useVideoConfig = (): VideoConfig => timeline("useVideoConfig()").config;

const FILL = {
  position: "absolute", top: 0, left: 0, right: 0, bottom: 0,
  width: "100%", height: "100%", display: "flex", flexDirection: "column",
};

const UNSUPPORTED_TIMING = ["loop", "playbackRate"];

// Returns the timeline for children, or null when the sequence is not visible.
function enter(props: any): Timeline | null {
  const { from = 0, durationInFrames = Infinity, trimBefore = 0, freeze, width, height } = props;
  if (typeof from !== "number" || from !== from) throw new Error("<Sequence>: from must be a number");
  if (typeof durationInFrames !== "number" || !(durationInFrames > 0)) {
    throw new Error(`<Sequence>: durationInFrames must be a positive number, got ${durationInFrames}`);
  }
  for (const name of UNSUPPORTED_TIMING) {
    if (props[name] !== undefined && props[name] !== false && props[name] !== 1) {
      throw new Error(`<Sequence>: ${name} is not supported`);
    }
  }
  const parent = timeline("<Sequence>");
  const frame = parent.frame - from;
  if (props.hidden || frame < 0 || frame >= durationInFrames) return null;
  if (freeze === true) throw new Error("<Sequence>: freeze must be a frame number");
  let config = parent.config;
  if (durationInFrames !== Infinity || width !== undefined || height !== undefined) {
    config = {
      ...config,
      width: width ?? config.width,
      height: height ?? config.height,
      durationInFrames: durationInFrames === Infinity ? config.durationInFrames : durationInFrames,
    };
  }
  const frozen = typeof freeze === "number";
  return { frame: frozen ? freeze : frame + trimBefore, config, frozen: frozen || parent.frozen };
}

export function Sequence(props: any): any {
  const value = enter(props);
  if (value === null) return null;
  let children = props.children;
  if (props.layout !== "none") {
    const style: any = { ...FILL };
    if (props.width !== undefined) style.width = props.width;
    if (props.height !== undefined) style.height = props.height;
    children = element("div", {
      className: props.className,
      style: props.style ? Object.assign(style, props.style) : style,
      children,
    });
  }
  return element(TimelineContext, { value, children });
}

const TIMING_PROPS = ["from", "durationInFrames", "trimBefore", "freeze", "hidden", ...UNSUPPORTED_TIMING];

export function AbsoluteFill(props: any): any {
  const box = element("div", { ...props, style: props.style ? { ...FILL, ...props.style } : FILL });
  for (const name of TIMING_PROPS) {
    if (props[name] !== undefined) {
      const value = enter(props);
      return value && element(TimelineContext, { value, children: box });
    }
  }
  return box;
}

// Set by js/bundle.mjs to the public/ folder of the project, or "" when there is none.
declare const __HGB_PUBLIC_DIR__: string;
export const staticFile = (path: string): string => (__HGB_PUBLIC_DIR__ || "/public") + "/" + path.replace(/^\/+/, "");

// ---- Compositions ----------------------------------------------------------

type CompositionProps = {
  id: string;
  component: any;
  width?: number;
  height?: number;
  fps?: number;
  durationInFrames?: number;
  defaultProps?: any;
  calculateMetadata?: CalculateMetadataFunction<any>;
};
export type CalculateMetadataFunction<T> = (options: {
  props: T;
  defaultProps: T;
  abortSignal: any;
  compositionId: string;
  isRendering: boolean;
}) => any;
type Resolved = { component: any; config: VideoConfig };

let root: any = null;
let compositions: Map<string, CompositionProps> | null = null;
let collecting: Map<string, CompositionProps> | null = null;

export function registerRoot(component: any): void {
  if (typeof component !== "function") throw new Error("registerRoot(): expected a component");
  if (root !== null) throw new Error("registerRoot() was called more than once");
  root = component;
}

export function Composition(props: CompositionProps): null {
  if (collecting === null) throw new Error("<Composition> can only be used inside the root component");
  if (typeof props.id !== "string" || props.id === "") throw new Error("<Composition> needs an id");
  if (typeof props.component !== "function") {
    throw new Error(`<Composition id="${props.id}"> needs a component (lazyComponent is not supported)`);
  }
  if (collecting.has(props.id)) throw new Error(`Duplicate composition id "${props.id}"`);
  collecting.set(props.id, props);
  return null;
}

export const Folder = (props: any): any => props.children;

let inputProps: any = {};
export const getInputProps = (): any => inputProps;

function getCompositions(): Map<string, CompositionProps> {
  if (compositions !== null) return compositions;
  if (root === null) throw new Error("The bundle did not call registerRoot()");
  const found = new Map<string, CompositionProps>();
  collecting = found;
  try {
    collectTree(element(root, {}));
  } finally {
    collecting = null;
  }
  return (compositions = found);
}

async function resolve(composition: CompositionProps, input: any): Promise<Resolved> {
  const { id, component, defaultProps = {}, calculateMetadata } = composition;
  let props = { ...defaultProps, ...input };
  let meta: any = {};
  if (calculateMetadata) {
    const abortSignal = { aborted: false, addEventListener() {}, removeEventListener() {} };
    meta = (await calculateMetadata({ props, defaultProps, abortSignal, compositionId: id, isRendering: true })) ?? {};
    if (meta.props) props = meta.props;
  }
  const config: any = { id };
  for (const name of ["width", "height", "fps", "durationInFrames"] as const) {
    const value = meta[name] ?? composition[name];
    const valid = typeof value === "number" && value > 0 && value <= 0x7fffffff;
    if (!valid || (name !== "fps" && !Number.isInteger(value))) {
      throw new Error(`Composition "${id}" has an invalid ${name}: ${value}`);
    }
    config[name] = value;
  }
  config.defaultProps = defaultProps;
  config.props = props;
  return { component, config };
}

// ---- Host entry points -----------------------------------------------------
// prepare() may finish asynchronously; the bridge drains the job queue before
// calling list(), render() or audioClips().

let resolved: Resolved[] | null = null;
let failure: { error: unknown } | null = null;

function settled(): Resolved[] {
  if (failure !== null) throw failure.error;
  if (resolved === null) throw new Error("calculateMetadata() never settled (timers and network are unavailable)");
  return resolved;
}

(globalThis as any).__sirHost = {
  prepare(id: string | null, propsJson: string): void {
    resolved = null;
    failure = null;
    const input = propsJson === "" ? {} : JSON.parse(propsJson);
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new Error("Input props must be a JSON object");
    }
    inputProps = input;
    const all = getCompositions();
    let selected = [...all.values()];
    if (id !== null) {
      const one = all.get(id);
      if (!one) throw new Error(`No composition "${id}" (available: ${[...all.keys()].join(", ")})`);
      selected = [one];
    }
    Promise.all(selected.map((composition) => resolve(composition, input))).then(
      (value) => {
        resolved = value;
      },
      (error) => {
        failure = { error };
      },
    );
  },
  list(): string {
    return JSON.stringify(
      settled().map(({ config: { id, width, height, fps, durationInFrames } }) => ({
        id, width, height, fps, durationInFrames,
      })),
    );
  },
  render(frame: number): void {
    const { component, config } = settled()[0];
    if (frame < 0 || frame >= config.durationInFrames) {
      throw new Error(`Frame ${frame} is outside "${config.id}" (0..${config.durationInFrames - 1})`);
    }
    setViewport(config.width, config.height);
    atFrame(frame, config, () => drawTree(element(component, config.props), config.width, config.height));
  },
  fonts(): string {
    // Components around <Composition> may load fonts, too.
    getCompositions();
    return JSON.stringify(customFaces());
  },
  audioClips(): string {
    const { component, config } = settled()[0];
    const tree = element(component, config.props);
    return JSON.stringify(
      collectAudio(config.durationInFrames, config.fps, (frame) => atFrame(frame, config, () => collectTree(tree))),
    );
  },
};

function atFrame(frame: number, config: VideoConfig, run: () => void): void {
  TimelineContext.current = { frame, config, frozen: false };
  setRendering(true);
  try {
    run();
  } finally {
    setRendering(false);
    TimelineContext.current = null;
  }
}
