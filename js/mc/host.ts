// Drives the scenes of a project frame by frame; called by csrc/mc_bridge.c.
import { Color, type Project, type SceneContext, consumesClock, currentVersion, threads, toColor, withScene } from './core';
import { createView, playingVideos, resetNodes, type SceneDescription, type Sound, type Video } from './2d';
import { native } from './dlr1';
import { forgetFonts } from './layout';

interface SceneMeta {
  timeEvents?: { name: string; targetTime: number }[];
  seed?: number;
}
interface NamedScene extends SceneDescription {
  name: string;
  meta: SceneMeta;
}
interface ProjectMeta {
  shared?: { size?: { x: number; y: number }; background?: string | null; audioOffset?: number };
  rendering?: { fps?: number; resolutionScale?: number };
}

let project: Project;
let name = '';
let scenes: NamedScene[] = [];
let fps = 30;
let scale = 1;
let size = { x: 1920, y: 1080 };
let background: Color | null = null;
/** Seconds by which the audio starts later than the first frame. */
let audioOffset = 0;

/** Lengths of the scenes in frames, as far as they have been played. */
let durations: (number | undefined)[] = [];

/** Consecutive frames in which a video plays without a jump in time or volume. */
interface SoundRun extends Sound {
  frame: number;
  frames: number;
}
interface AudioClip {
  path: string;
  timelineStartSec: number;
  sourceTrimStartSec: number;
  durationSec: number;
  volume: number;
}
/** What the videos of each scene sound like, for the scenes with a known length. */
let sounds: SoundRun[][] = [];

/** The clips of a run in a scene that starts at `offset` seconds: one for every time the video loops. */
function toClips(run: SoundRun, offset: number): AudioClip[] {
  const { path, position, loop, duration, volume } = run;
  const start = offset + run.frame / fps;
  const end = position + run.frames / fps;
  const clips: AudioClip[] = [];
  const add = (from: number, to: number, origin: number) => {
    if (to - from < 1e-6) return;
    clips.push({ path, timelineStartSec: start + (from - position), sourceTrimStartSec: from - origin, durationSec: to - from, volume });
  };
  if (!(duration > 0)) add(position, end, 0);
  else if (!loop) add(position, Math.min(end, duration), 0);
  else {
    for (let i = Math.floor(position / duration); i * duration < end; i++) {
      add(Math.max(position, i * duration), Math.min(end, (i + 1) * duration), i * duration);
    }
  }
  return clips;
}

/** A scene being played. */
class Playback {
  readonly index: number;
  frame = 0;
  done = false;
  readonly context: SceneContext;
  private readonly frames: Generator<void, void, void>;
  private readonly sounds: SoundRun[] = [];
  private readonly heard = new Map<Video, SoundRun>();

  constructor(index: number) {
    this.index = index;
    const { runner, meta } = scenes[index];
    resetNodes();
    const view = createView(size.x, size.y);
    this.context = {
      fps,
      frame: 0,
      width: size.x,
      height: size.y,
      seed: meta.seed ?? 0,
      events: new Map((meta.timeEvents ?? []).map(event => [event.name, event.targetTime])),
      view,
    };
    this.frames = withScene(this.context, () => threads(runner(view), 1 / fps));
    this.step();
  }
  private step(): void {
    withScene(this.context, () => {
      if (this.frame > 0) for (const video of playingVideos) video.advance();
      this.done = !!this.frames.next().done;
      if (!this.done) for (const video of playingVideos) this.listen(video);
    });
    if (this.done) {
      durations[this.index] = this.frame;
      sounds[this.index] = this.sounds;
    }
  }
  /** Notes down what a video sounds like in the current frame. */
  private listen(video: Video): void {
    const sound = video.sound();
    if (!sound) return;
    const last = this.heard.get(video);
    if (
      last && last.frame + last.frames === this.frame && Math.abs(last.position + last.frames / fps - sound.position) < 1e-6 &&
      last.path === sound.path && last.volume === sound.volume && last.loop === sound.loop
    ) {
      last.frames++;
      return;
    }
    const run = { ...sound, frame: this.frame, frames: 1 };
    this.heard.set(video, run);
    this.sounds.push(run);
  }
  /** Plays until `frame`, or until the scene ends. */
  seek(frame: number): void {
    while (this.frame < frame && !this.done) {
      this.context.frame = ++this.frame;
      this.step();
    }
  }
}

let current: Playback | null = null;
/** What the native buffer holds: a playback and the version it was drawn at. */
let drawn: Playback | null = null;
let drawnVersion = 0;

function play(index: number, frame: number): Playback {
  if (!current || current.index !== index || current.frame > frame) {
    // Let go of the old nodes before making new ones.
    current = drawn = null;
    current = new Playback(index);
  }
  try {
    current.seek(frame);
  } catch (error) {
    current = null;
    throw error;
  }
  return current;
}

function draw(playback: Playback): void {
  const version = currentVersion();
  if (drawn === playback && drawnVersion === version && !consumesClock()) return;
  drawn = null;
  const width = Math.round(size.x * scale);
  const height = Math.round(size.y * scale);
  native.begin(width, height);
  if (background !== null && background.a > 0) native.fillRect(0, 0, width, height, 0, background.packed());
  withScene(playback.context, () => playback.context.view.render(scale, 0, 0, scale, 0, 0, 1, null, false));
  drawn = playback;
  drawnVersion = version;
}

function duration(index: number): number {
  if (durations[index] === undefined) play(index, Infinity);
  return durations[index]!;
}

/** Index of the scene called `id`, or -1 for the whole project. */
function findScene(id: string): number {
  const only = scenes.findIndex(scene => scene.name === id);
  if (id !== name && only < 0) {
    throw new Error(`Unknown composition "${id}". Available: ${[name, ...scenes.map(scene => scene.name)].join(', ')}`);
  }
  return id === name ? -1 : only;
}

const host = {
  list(): string {
    scenes.forEach((_, i) => duration(i));
    return host.describe();
  },
  /** Like `list`, but with 0 for the lengths that are not known yet. */
  describe(): string {
    const common = { width: Math.round(size.x * scale), height: Math.round(size.y * scale), fps };
    const parts = scenes.map((scene, i) => ({ id: scene.name, ...common, durationInFrames: durations[i] ?? 0, audio: '' }));
    // Motion Canvas exports one more frame after the last scene has ended.
    const total = scenes.every((_, i) => durations[i] !== undefined) ? parts.reduce((sum, part) => sum + part.durationInFrames, 1) : 0;
    return JSON.stringify([{ id: name, ...common, durationInFrames: total, audio: project.audio ?? '', audioOffset }, ...parts]);
  },
  /** The project's audio track and the sound of its videos, in seconds from the start of `id`. */
  audioClips(id: string): string {
    const only = findScene(id);
    if (only >= 0) {
      duration(only);
      return JSON.stringify(sounds[only].flatMap(run => toClips(run, 0)));
    }
    const clips: AudioClip[] = [];
    let frames = 0;
    for (let i = 0; i < scenes.length; i++) {
      const length = duration(i);
      clips.push(...sounds[i].flatMap(run => toClips(run, frames / fps)));
      frames += length;
    }
    if (project.audio) {
      const start = Math.max(0, audioOffset);
      const durationSec = (frames + 1) / fps - start;
      if (durationSec > 0) {
        clips.unshift({ path: project.audio, timelineStartSec: start, sourceTrimStartSec: Math.max(0, -audioOffset), durationSec, volume: 1 });
      }
    }
    return JSON.stringify(clips);
  },
  render(id: string, frame: number): void {
    const only = findScene(id);
    if (frame >= 0) {
      const last = only < 0 ? scenes.length - 1 : only;
      let local = frame;
      for (let i = Math.max(0, only); i <= last; i++) {
        const length = durations[i];
        if (length === undefined || local < length) {
          const playback = play(i, local);
          if (!playback.done) {
            draw(playback);
            return;
          }
        }
        local -= durations[i]!;
      }
      if (only < 0 && local === 0) {
        draw(play(last, durations[last]!));
        return;
      }
    }
    throw new Error(`Frame ${frame} is outside of "${id}"`);
  },
  /** Fonts were registered: every measurement may be different now. */
  reset(): void {
    forgetFonts();
    current = drawn = null;
    durations = [];
    sounds = [];
  },
};

export function nameScene(scene: SceneDescription, sceneName: string, meta: SceneMeta): NamedScene {
  if (typeof scene?.runner !== 'function') throw new Error(`"${sceneName}" does not export a scene made with makeScene2D()`);
  return { ...scene, name: sceneName, meta };
}

export function registerProject(settings: Project, fallbackName: string, meta: ProjectMeta): void {
  if (!Array.isArray(settings?.scenes)) throw new Error('The entry point does not export a project made with makeProject()');
  project = settings;
  name = settings.name ?? fallbackName;
  scenes = settings.scenes;
  fps = meta.rendering?.fps ?? 30;
  scale = meta.rendering?.resolutionScale ?? 1;
  size = meta.shared?.size ?? size;
  audioOffset = meta.shared?.audioOffset ?? 0;
  background = toColor(meta.shared?.background ?? null);
  (globalThis as any).__mcHost = host;
}
