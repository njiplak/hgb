// The current frame and composition, as <Sequence> and friends set them up.
import { createContext } from "./core";

export type VideoConfig = {
  id: string;
  width: number;
  height: number;
  fps: number;
  durationInFrames: number;
  defaultProps: any;
  props: any;
};
/** `frozen`: inside a <Sequence freeze>, where time stands still and nothing sounds. */
export type Timeline = { frame: number; config: VideoConfig; frozen: boolean };
export const TimelineContext = createContext<Timeline | null>(null);

export function timeline(hook: string): Timeline {
  const current = TimelineContext.current;
  if (current === null) throw new Error(`${hook} can only be called inside a composition`);
  return current;
}
