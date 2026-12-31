// Sizes and lengths read from file headers by csrc/qjs_bridge.c, once per file.
import { native } from "./style";

export type MediaInfo = { width: number; height: number; duration: number; hasAudio: boolean };

const images = new Map<string, number[] | undefined>();
const media = new Map<string, MediaInfo | undefined>();

/** Pixel size of an image, or undefined when it cannot be read. */
export function probeImage(path: string): number[] | undefined {
  if (!images.has(path)) images.set(path, native.probeImage(path));
  return images.get(path);
}

/** Facts about an MP4, QuickTime, M4A or WAV file, with 0 for unknown ones; undefined for any other file. */
export function probeMedia(path: string): MediaInfo | undefined {
  if (!media.has(path)) {
    const info = native.probeMedia(path);
    media.set(path, info && { width: info[0], height: info[1], duration: info[2], hasAudio: info[3] !== 0 });
  }
  return media.get(path);
}
