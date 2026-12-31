// <Img>, <Video>, <OffthreadVideo> and <Audio>, and the list of everything that sounds.
import { ELEMENT, VIDEO_TAG } from "./core";
import { localPath } from "./fonts";
import { probeMedia } from "./probe";
import { timeline } from "./timeline";

export function Img(props: any): any {
  return { $$typeof: ELEMENT, type: "img", props, key: null };
}

/** Whether the bundle has any component with sound; unused ones are dropped by the bundler. */
export let hasSound = false;
function sounding(component: (props: any) => any): (props: any) => any {
  hasSound = true;
  return component;
}

/** A sound during one frame. `time` is where the source would be without looping. */
type Sound = {
  path: string;
  time: number;
  rate: number;
  volume: number;
  loopStart: number;
  /** 0 when the source does not loop. */
  loopEnd: number;
};
let sounds: Sound[] | null = null;

type Player = Sound & { muted: boolean };

const number = (what: string, name: string, value: any, min: number): number => {
  if (typeof value !== "number" || !(value >= min) || value === Infinity) {
    throw new Error(`${what}: ${name} must be a number of at least ${min}, got ${String(value)}`);
  }
  return value;
};

/** Where a loop is at `time`, both in seconds of the source. */
function wrap(time: number, start: number, end: number): number {
  const length = end - start;
  const phase = (time - start) % length;
  // 0.3 % 0.1 is just below 0.1, but means the first frame.
  return length - phase < 1e-6 ? start : start + phase;
}

/** State of a player at the current frame, or null before its start and after its end. */
function play(props: any, what: string): Player | null {
  const { frame, config: { fps }, frozen } = timeline(what);
  const path = localPath(props.src, what);
  const from = number(what, "startFrom", props.startFrom ?? props.trimBefore ?? 0, 0);
  const until = props.endAt ?? props.trimAfter;
  if (until !== undefined && !(number(what, "endAt", until, 0) > from)) {
    throw new Error(`${what}: endAt must be greater than startFrom`);
  }
  const rate = number(what, "playbackRate", props.playbackRate ?? 1, 0);
  if (rate === 0) throw new Error(`${what}: playbackRate must be greater than 0`);
  const position = from + frame * rate;
  const loopStart = from / fps;
  let loopEnd = 0;
  if (props.loop) {
    const duration = probeMedia(path)?.duration || Infinity;
    const end = Math.min(duration, until === undefined ? Infinity : until / fps);
    // A source of unknown length plays once.
    if (end !== Infinity && end - loopStart > 1e-3) loopEnd = end;
  }
  if (loopEnd === 0 && until !== undefined && position >= until) return null;
  let volume = props.volume ?? 1;
  if (typeof volume === "function") volume = volume(frame);
  volume = number(what, "volume", volume, 0);
  const muted = !!props.muted || frozen;
  const state = { path, time: Math.max(0, position / fps), rate, volume, loopStart, loopEnd, muted };
  if (sounds !== null && !muted && volume > 0) sounds.push(state);
  return state;
}

function video(what: string): (props: any) => any {
  return (props: any) => {
    const state = play(props, what);
    if (state === null) return null;
    const { path, muted, volume, loopStart, loopEnd } = state;
    let { time } = state;
    if (loopEnd > 0) time = wrap(time, loopStart, loopEnd);
    if (sounds === null) {
      // The last frame stays, so what is drawn does not change any more either.
      const duration = probeMedia(path)?.duration;
      if (duration) time = Math.min(time, duration);
    }
    const { style, className, width, height } = props;
    return {
      $$typeof: ELEMENT,
      type: VIDEO_TAG,
      key: null,
      props: { path, time, muted, volume, style, className, width, height },
    };
  };
}

export const Video = /* @__PURE__ */ sounding(/* @__PURE__ */ video("<Video>"));
export const OffthreadVideo = /* @__PURE__ */ sounding(/* @__PURE__ */ video("<OffthreadVideo>"));
export const Audio = /* @__PURE__ */ sounding((props: any) => {
  play(props, "<Audio>");
  return null;
});

// ---- Audio clips -----------------------------------------------------------

export type AudioClip = {
  path: string;
  timelineStartSec: number;
  sourceTrimStartSec: number;
  durationSec: number;
  volume: number;
  /** Only present when it is not 1. */
  playbackRate?: number;
};

type Run = Sound & { from: number; next: number };

const micro = (seconds: number): number => Math.round(seconds * 1e6) / 1e6;

function addClips(out: AudioClip[], run: Run, fps: number): void {
  const { path, rate, volume, loopStart, loopEnd } = run;
  const info = probeMedia(path);
  if (info && !info.hasAudio) return;
  let start = run.from / fps;
  let left = (run.next - run.from) / fps;
  let source = loopEnd > 0 ? wrap(run.time, loopStart, loopEnd) : run.time;
  // Past the end of the source there is nothing to hear.
  if (info && info.duration > 0 && source >= info.duration) return;
  while (left > 1e-6) {
    const duration = loopEnd > 0 ? Math.min(left, (loopEnd - source) / rate) : left;
    const clip: AudioClip = {
      path,
      timelineStartSec: micro(start),
      sourceTrimStartSec: micro(source),
      durationSec: micro(duration),
      volume,
    };
    if (rate !== 1) clip.playbackRate = rate;
    out.push(clip);
    start += duration;
    left -= duration;
    source = loopStart;
  }
}

/** Walks every frame and joins what sounds without a jump into clips. */
export function collectAudio(frames: number, fps: number, walkFrame: (frame: number) => void): AudioClip[] {
  if (!hasSound) return [];
  const runs: Run[] = [];
  let active: Run[] = [];
  const current: Sound[] = [];
  sounds = current;
  try {
    for (let frame = 0; frame < frames; frame++) {
      current.length = 0;
      walkFrame(frame);
      for (const sound of current) {
        const run = active.find(
          (r) =>
            r.next === frame && r.path === sound.path && r.rate === sound.rate && r.volume === sound.volume &&
            r.loopStart === sound.loopStart && r.loopEnd === sound.loopEnd &&
            Math.abs(r.time + ((frame - r.from) * r.rate) / fps - sound.time) < 1e-6,
        );
        if (run) run.next = frame + 1;
        else {
          const added = { ...sound, from: frame, next: frame + 1 };
          runs.push(added);
          active.push(added);
        }
      }
      active = active.filter((r) => r.next === frame + 1);
    }
  } finally {
    sounds = null;
  }
  const clips: AudioClip[] = [];
  for (const run of runs) addClips(clips, run, fps);
  // Stable, so clips that start together keep the order of the tree.
  return clips.sort((a, b) => a.timelineStartSec - b.timelineStartSec);
}
