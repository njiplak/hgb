// The DLR1 writer. Commands are encoded in C (csrc/mc_bridge.c), directly into
// the buffer mc_render_frame() returns; see docs/MOTION_CANVAS_CONTRACT.md.

export interface Native {
  /** Scratch space for the points of the next `path()`, as x, y pairs. */
  points: Float64Array;
  /** Scratch space for the dash pattern of the next `circleStroke()` or `path()`. */
  dashes: Float64Array;
  begin(width: number, height: number): void;
  pushLayer(opacity: number, hasTransform: number, cx: number, cy: number, m00: number, m01: number, m10: number, m11: number, tx: number, ty: number): void;
  popLayer(): void;
  boxShadow(x: number, y: number, w: number, h: number, radius: number, dx: number, dy: number, blur: number, spread: number, color: number): void;
  fillRect(x: number, y: number, w: number, h: number, radius: number, color: number): void;
  linearGradient(x: number, y: number, w: number, h: number, radius: number, angle: number, stops: number[]): void;
  strokeRect(x: number, y: number, w: number, h: number, radius: number, width: number, color: number): void;
  text(
    x: number, y: number, size: number, spacing: number, family: number, italic: number, weight: number, fill: number,
    stroke: number, strokeWidth: number, strokeFirst: number,
    blur: number, dx: number, dy: number, shadow: number, text: string,
  ): void;
  radialGradient(
    x: number, y: number, w: number, h: number, radius: number, isCircle: number,
    cx0: number, cy0: number, r0: number, cx1: number, cy1: number, r1: number, stops: number[],
  ): void;
  circleFill(
    cx: number, cy: number, rx: number, ry: number, start: number, end: number, closed: number, color: number,
    blur: number, dx: number, dy: number, shadow: number,
  ): void;
  circleStroke(
    cx: number, cy: number, rx: number, ry: number, start: number, end: number, closed: number, cap: number, width: number, color: number,
    blur: number, dx: number, dy: number, shadow: number, dashCount: number,
  ): void;
  path(
    flags: number, cap: number, join: number, dashCount: number, fill: number, stroke: number, width: number, arrow: number,
    blur: number, dx: number, dy: number, shadow: number, pointCount: number,
  ): void;
  pushClip(x: number, y: number, w: number, h: number, radius: number): void;
  popClip(): void;
  pushBlur(radius: number): void;
  popBlur(): void;
  /** `fit`: 0 = fill, 1 = contain, 2 = cover, 3 = none. */
  drawImage(x: number, y: number, w: number, h: number, radius: number, fit: number, opacity: number, path: string): void;
  /** `time` is the position in the source file, in seconds. */
  drawVideo(x: number, y: number, w: number, h: number, radius: number, fit: number, opacity: number, time: number, path: string): void;
}

declare const __mcNative: Native;
/** Advance width of one line of text in pixels, kerning included. */
declare const __mc_measure_text: (text: string, family: number, italic: number, weight: number, size: number) => number;
/** `[ascent, descent]` of the matching face, per unit of font size. */
declare const __mc_font_metrics: (family: number, italic: number, weight: number) => number[];
/** Id of the registered custom font (3 and up) with this name, or -1. */
declare const __mc_find_family: (name: string) => number;
/** `[width, height]` of an image file; throws when it cannot be read. */
declare const __mc_probe_image: (path: string) => number[];
/** `[width, height, seconds, has sound]` of an MP4 or QuickTime file, 0 where unknown; undefined when it cannot be read. */
declare const __mc_probe_video: (path: string) => number[] | undefined;

export const native: Native = __mcNative;
export const measureText = __mc_measure_text;
export const fontMetrics = __mc_font_metrics;
export const findFamily = __mc_find_family;
export const probeImage = __mc_probe_image;
export const probeVideo = __mc_probe_video;

export const FIT_FILL = 0;

export const PATH_CLOSED = 1;
export const PATH_STROKE_FIRST = 2;
export const PATH_START_ARROW = 4;
export const PATH_END_ARROW = 8;
