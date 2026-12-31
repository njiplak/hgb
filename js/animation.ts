// interpolate(), Easing and spring(), written from their documented behaviour.

type EasingFn = (t: number) => number;
type Extrapolate = "extend" | "clamp" | "identity" | "wrap";
export type InterpolateOptions = {
  easing?: EasingFn | EasingFn[];
  extrapolateLeft?: Extrapolate;
  extrapolateRight?: Extrapolate;
};

function checkRange(name: string, range: readonly number[]): void {
  for (let i = 0; i < range.length; i++) {
    if (typeof range[i] !== "number" || range[i] !== range[i]) {
      throw new Error(`interpolate(): ${name} must contain only numbers`);
    }
  }
}

export function interpolate(
  input: number,
  inputRange: readonly number[],
  outputRange: readonly number[],
  options?: InterpolateOptions,
): number {
  if (typeof input !== "number" || input !== input) {
    throw new Error("interpolate(): input must be a number");
  }
  const n = inputRange.length;
  if (n !== outputRange.length) {
    throw new Error(`interpolate(): inputRange (${n}) and outputRange (${outputRange.length}) differ in length`);
  }
  if (n < 2) throw new Error("interpolate(): ranges need at least 2 values");
  checkRange("inputRange", inputRange);
  checkRange("outputRange", outputRange);
  for (let i = 1; i < n; i++) {
    if (!(inputRange[i] > inputRange[i - 1])) {
      throw new Error(`interpolate(): inputRange must be strictly increasing, got [${inputRange}]`);
    }
  }
  if ((options as any)?.output === "perceptual-scale") {
    throw new Error("interpolate(): output 'perceptual-scale' is not supported");
  }

  let x = input;
  const first = inputRange[0];
  const last = inputRange[n - 1];
  if (x < first || x > last) {
    const mode = (x < first ? options?.extrapolateLeft : options?.extrapolateRight) ?? "extend";
    if (mode === "identity") return x;
    if (mode === "clamp") x = x < first ? first : last;
    else if (mode === "wrap") {
      const span = last - first;
      x = ((((x - first) % span) + span) % span) + first;
    } else if (mode !== "extend") throw new Error(`interpolate(): unknown extrapolation '${mode}'`);
  }

  let i = 0;
  while (i < n - 2 && x >= inputRange[i + 1]) i++;
  const from = outputRange[i];
  const to = outputRange[i + 1];
  if (from === to) return from;
  let t = (x - inputRange[i]) / (inputRange[i + 1] - inputRange[i]);
  const easing = options?.easing;
  if (easing !== undefined) t = (typeof easing === "function" ? easing : easing[i])(t);
  return from + t * (to - from);
}

// CSS-style cubic Bezier through (0,0) (x1,y1) (x2,y2) (1,1).
function bezier(x1: number, y1: number, x2: number, y2: number): EasingFn {
  if (!(x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1)) {
    throw new Error("Easing.bezier(): x values must be in [0, 1]");
  }
  const at = (s: number, a: number, b: number) =>
    ((1 - 3 * b + 3 * a) * s + (3 * b - 6 * a)) * s * s + 3 * a * s;
  const slope = (s: number, a: number, b: number) =>
    3 * (1 - 3 * b + 3 * a) * s * s + 2 * (3 * b - 6 * a) * s + 3 * a;
  return (x) => {
    if (x1 === y1 && x2 === y2) return x;
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    // Newton's method, falling back to bisection whenever it leaves the bracket.
    let lo = 0;
    let hi = 1;
    let s = x;
    for (let i = 0; i < 60; i++) {
      const error = at(s, x1, x2) - x;
      if (Math.abs(error) < 1e-12) break;
      if (error > 0) hi = s;
      else lo = s;
      const next = s - error / slope(s, x1, x2);
      s = next > lo && next < hi ? next : (lo + hi) / 2;
    }
    return at(s, y1, y2);
  };
}

export const Easing = {
  linear: (t: number) => t,
  quad: (t: number) => t * t,
  cubic: (t: number) => t * t * t,
  poly: (n: number): EasingFn => (t) => t ** n,
  sin: (t: number) => 1 - Math.cos((t * Math.PI) / 2),
  circle: (t: number) => 1 - Math.sqrt(1 - t * t),
  exp: (t: number) => 2 ** (10 * (t - 1)),
  ease: bezier(0.42, 0, 1, 1),
  bezier,
  in: (easing: EasingFn): EasingFn => easing,
  out: (easing: EasingFn): EasingFn => (t) => 1 - easing(1 - t),
  inOut: (easing: EasingFn): EasingFn => (t) =>
    t < 0.5 ? easing(t * 2) / 2 : 1 - easing((1 - t) * 2) / 2,
};

export type SpringConfig = {
  damping?: number;
  mass?: number;
  stiffness?: number;
  overshootClamping?: boolean;
};

// Closed-form damped harmonic oscillator released from 0 at rest, target 1.
// Like Reanimated (which the spring() docs credit), damping ratios above 1 use
// the critically damped curve rather than the slower overdamped one.
function oscillator(seconds: number, config: SpringConfig): number {
  const { damping = 10, mass = 1, stiffness = 100, overshootClamping = false } = config;
  if (!(damping > 0)) throw new Error("spring(): damping must be greater than 0");
  if (!(mass > 0)) throw new Error("spring(): mass must be greater than 0");
  if (!(stiffness > 0)) throw new Error("spring(): stiffness must be greater than 0");
  if (seconds <= 0) return 0;
  const omega = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  let value: number;
  if (zeta < 1) {
    const damped = omega * Math.sqrt(1 - zeta * zeta);
    const phase = damped * seconds;
    value =
      1 -
      Math.exp(-zeta * omega * seconds) *
        (Math.cos(phase) + ((zeta * omega) / damped) * Math.sin(phase));
  } else {
    value = 1 - Math.exp(-omega * seconds) * (1 + omega * seconds);
  }
  return overshootClamping && value > 1 ? 1 : value;
}

// First frame from which the spring stays within `threshold` of its target.
export function measureSpring({
  fps,
  config = {},
  threshold = 0.005,
}: {
  fps: number;
  config?: SpringConfig;
  threshold?: number;
}): number {
  if (!(threshold > 0)) throw new Error("measureSpring(): threshold must be greater than 0");
  if (threshold >= 1) return 0;
  // Beyond this time the decay envelope alone is under the threshold.
  const { damping = 10, mass = 1, stiffness = 100 } = config;
  const omega = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  let limit = 1;
  const envelope = (t: number) =>
    zeta < 1
      ? Math.exp(-zeta * omega * t) / Math.sqrt(1 - zeta * zeta)
      : Math.exp(-omega * t) * (1 + omega * t);
  while (envelope(limit / fps) >= threshold) limit *= 2;
  let frame = limit;
  while (frame > 0 && Math.abs(oscillator((frame - 1) / fps, config) - 1) < threshold) frame--;
  return frame;
}

export function spring({
  frame,
  fps,
  config = {},
  from = 0,
  to = 1,
  delay = 0,
  reverse = false,
  durationInFrames,
  durationRestThreshold,
}: {
  frame: number;
  fps: number;
  config?: SpringConfig;
  from?: number;
  to?: number;
  delay?: number;
  reverse?: boolean;
  durationInFrames?: number;
  durationRestThreshold?: number;
}): number {
  if (typeof frame !== "number" || frame !== frame) throw new Error("spring(): frame must be a number");
  if (!(fps > 0)) throw new Error("spring(): fps must be greater than 0");
  let f = frame - delay;
  if (reverse || durationInFrames !== undefined) {
    const natural = measureSpring({ fps, config, threshold: durationRestThreshold });
    const total = durationInFrames ?? natural;
    if (reverse) f = total - f;
    if (durationInFrames !== undefined) {
      if (f > total) return to;
      f = (f * natural) / total;
    }
  }
  return from + (to - from) * oscillator(f / fps, config);
}
