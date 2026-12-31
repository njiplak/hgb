import {Gradient, Line, Node, Rect, Txt} from '@motion-canvas/2d';
import {createSignal, linear} from '@motion-canvas/core';

import {ACT, FPS} from '../timeline';

export const SANS = 'Inter';
export const MONO = 'JetBrains Mono';
export const SERIF = 'STIX Two Text';

export const C = {
  white: '#f7f5f0', ink: '#14110f', orange: '#ff6a1a',
  void: '#070204', bone: '#f8e9e6', blood: '#ff2b45', crimson: '#d91e36',
  black: '#090305', cobalt: '#1d5bf5', cream: '#f5efe6', ash: '#9a7378',
};

// ---- Time ------------------------------------------------------------------

export const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** Progress of `t` through [from, from + length]. */
export const span = (t: number, from: number, length: number) => clamp01((t - from) / length);
export const outExpo = (k: number) => (k >= 1 ? 1 : 1 - Math.pow(2, -10 * k));
export const outCubic = (k: number) => 1 - Math.pow(1 - k, 3);
export const inOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
export const mix = (a: number, b: number, k: number) => a + (b - a) * k;
/** Repeatable noise in [0, 1). */
export const hash = (n: number) => {
  const v = Math.sin(n * 127.1 + 11.7) * 43758.5453;
  return v - Math.floor(v);
};
/** Lands from large to its own size, and is gone before `at`. */
export const slam = (t: number, at: number, from = 1.35, length = 0.4) =>
  t < at - 1e-6 ? {scale: 1, opacity: 0} : {scale: mix(from, 1, outExpo(span(t, at, length))), opacity: mix(0.35, 1, span(t, at, 0.08))};
/** Camera kick that dies out after a hit. */
export function shake(t: number, at: number, amount = 26): [number, number] {
  if (t < at || t > at + 0.45) return [0, 0];
  const frame = Math.round(t * FPS);
  const force = amount * Math.pow(1 - (t - at) / 0.45, 2);
  return [(hash(frame) - 0.5) * 2 * force, (hash(frame + 99) - 0.5) * 2 * force];
}

/**
 * A scene drawn as a function of time. The tree is built when a frame is
 * painted, once per frame, from one signal that runs for the whole scene.
 */
export function* play(view: any, length: number, frame: (t: number) => any) {
  const time = createSignal(0);
  let built = -1;
  let nodes: any = null;
  const current = () => {
    const t = time();
    if (t !== built) {
      nodes = frame(Math.round(t * FPS) / FPS);
      built = t;
    }
    return nodes;
  };
  view.add(<Node>{current}</Node>);
  // Half a frame short: summed up 1/30 s steps would otherwise need one frame more.
  const end = length - 0.5 / FPS;
  yield* time(end, end, linear);
}

// ---- Pieces ----------------------------------------------------------------

/** Wider than the frame, because glitch strips slide sideways. */
export const Fill = ({color}: {color: string}) => <Rect size={[4200, 1080]} fill={color} />;

interface TextOptions {
  x?: number; y?: number; size?: number; weight?: number; fill?: string; font?: string;
  /** -1 left, 0 center, 1 right */
  anchor?: number; spacing?: number; opacity?: number; scale?: number | [number, number]; glow?: number; italic?: boolean;
  /** Dark outline that keeps small text readable on top of lines. */
  plate?: boolean;
}
export function text(value: string, o: TextOptions = {}) {
  const size = o.size ?? 48;
  const font = o.font ?? SANS;
  const spacing = o.spacing ?? (font === SANS ? -0.028 * size : font === SERIF ? -0.02 * size : 0);
  // The serif comes in one weight, so an outline makes it bold.
  const outline = font === SERIF ? {stroke: o.fill ?? C.bone, lineWidth: size * 0.016} : o.plate ? {stroke: C.void, lineWidth: 12, strokeFirst: true, lineJoin: 'round'} : {};
  return (
    <Txt
      text={value} x={o.x ?? 0} y={o.y ?? 0} offset={[o.anchor ?? 0, 0]}
      fontFamily={font} fontSize={size} fontWeight={o.weight ?? (font === MONO ? 500 : 800)} fontStyle={o.italic ? 'italic' : 'normal'}
      letterSpacing={spacing} lineHeight={size} fill={o.fill ?? C.bone} opacity={o.opacity ?? 1} scale={o.scale ?? 1}
      {...outline}
      shadowColor={o.glow ? 'rgba(255,30,60,0.85)' : undefined} shadowBlur={o.glow ?? 0}
    />
  );
}
export const mono = (value: string, o: TextOptions = {}) => text(value, {font: MONO, size: 24, ...o});

/** Registration marks in the corners, and the frame number of the whole film. */
export function marks(color: string, act: number, t: number, title: string) {
  const [w, h, arm] = [900, 480, 34];
  const total = Math.round(ACT.end * FPS);
  const frame = Math.min(total, Math.round((act + t) * FPS));
  return (
    <Node opacity={0.75}>
      {[[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => (
        <Line points={[[sx * (w - arm), sy * h], [sx * w, sy * h], [sx * w, sy * (h - arm)]]} stroke={color} lineWidth={2.5} />
      ))}
      {mono(title, {x: -w + 56, y: -h + 6, anchor: -1, size: 20, fill: color, plate: color === C.blood})}
      {mono(`FRAME ${String(frame).padStart(4, '0')} / ${total}`, {x: w - 56, y: h - 6, anchor: 1, size: 20, fill: color, plate: color === C.blood})}
    </Node>
  );
}

/** Black with a crimson glow in it. */
export function Void({x = 0, y = 0, radius = 900, strength = 0.34}: any) {
  return (
    <>
      <Fill color={C.void} />
      <Rect
        size={[1920, 1080]}
        fill={new Gradient({
          type: 'radial', from: [x, y], to: [x, y], fromRadius: 0, toRadius: radius,
          stops: [
            {offset: 0, color: `rgba(190,14,42,${strength})`},
            {offset: 0.45, color: `rgba(120,8,28,${strength * 0.45})`},
            {offset: 1, color: 'rgba(60,2,12,0)'},
          ],
        })}
      />
    </>
  );
}

/** A flash over everything, gone within a few frames. */
export const flash = (t: number, at: number, color = '#ff5a68', peak = 0.85) =>
  t >= at - 1e-6 && t < at + 0.2 ? <Rect size={[1920, 1080]} fill={color} opacity={peak * Math.pow(1 - (t - at) / 0.2, 2)} /> : null;

/**
 * Tears `before` into horizontal strips: shifted copies, solid bars, and more
 * and more of `after`. Both are functions, since every strip needs its own copy.
 */
export function glitch(t: number, from: number, to: number, before: () => any, after: () => any, inverted: () => any) {
  const k = span(t, from, to - from);
  const step = Math.round(t * FPS);
  const strips: any[] = [];
  let y = -540;
  for (let i = 0; y < 540; i++) {
    const seed = step * 37 + i * 5.3;
    const height = 26 + 150 * Math.pow(hash(seed), 2);
    const pick = hash(seed + 1);
    if (pick < 0.4 + 0.6 * k) {
      const kind = hash(seed + 2);
      const shift = (hash(seed + 3) - 0.5) * (260 + 700 * k);
      const middle = y + height / 2;
      if (kind < 0.24) {
        strips.push(<Rect y={middle} size={[1920, height]} fill={hash(seed + 4) < 0.6 ? C.crimson : C.black} />);
      } else {
        const content = kind < 0.24 + 0.5 * k ? after : kind < 0.8 ? inverted : before;
        strips.push(
          <Rect y={middle} size={[1920, height]} clip>
            <Node x={shift} y={-middle}>{content()}</Node>
          </Rect>,
        );
      }
    }
    y += height;
  }
  return <>{before()}{strips}</>;
}
