// Drives the scenes of a project frame by frame; called by csrc/mc_bridge.c.
import { Color, type Project, type SceneContext, consumesClock, currentVersion, threads, toColor, withScene } from './core';
import { createView, resetNodes, type SceneDescription } from './2d';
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

/** A scene being played. */
class Playback {
  readonly index: number;
  frame = 0;
  done = false;
  readonly context: SceneContext;
  private readonly frames: Generator<void, void, void>;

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
    this.done = !!withScene(this.context, () => this.frames.next()).done;
    if (this.done) durations[this.index] = this.frame;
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
  render(id: string, frame: number): void {
    const only = scenes.findIndex(scene => scene.name === id);
    if (id !== name && only < 0) {
      throw new Error(`Unknown composition "${id}". Available: ${[name, ...scenes.map(scene => scene.name)].join(', ')}`);
    }
    if (frame >= 0) {
      const last = id === name ? scenes.length - 1 : only;
      let local = frame;
      for (let i = id === name ? 0 : only; i <= last; i++) {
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
      if (id === name && local === 0) {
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
