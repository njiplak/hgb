// The one source of timing. The scenes and make-audio.mjs both read it, which
// is what keeps picture and sound in step. All times are in seconds, at 120 BPM.

export const FPS = 30;
export const BEAT = 0.5;

/** Start of each act; the last entry is the end of the film. */
export const ACT = {reveal: 0, hemoglobin: 5.5, benchmarks: 11.5, posters: 25.5, terminal: 32, closing: 38, end: 42};

/** Act 1, from the start of the act. */
export const REVEAL = {underline: 1.0, glitch: 2.1, hit: 2.5, tagline: 3.5};

/** Act 2: when each line slams in. */
export const SLAMS = [0, 2, 4];

/** Act 3: every drop runs white, glitch, blood. */
export const DROP = {length: 3.5, count: 4, glitch: 1.35, hit: 1.75};

/** Act 4 */
export const POSTER = {cut: 0.5, count: 4};
export const WORDS = {start: 2, step: 0.75, count: 4, lockup: 5};

/** Act 5 */
export const TERMINAL = {strike: 0.6, type: 1.0, punch: 3.5};
export const COMMAND = 'hgb render examples/launch/project.ts hgb-launch -o out.mp4';

/** When each character of COMMAND appears: about one per frame, with a breath after spaces. */
export const KEYSTROKES: number[] = (() => {
  let at = TERMINAL.type;
  return [...COMMAND].map(char => {
    const now = at;
    at += char === ' ' ? 0.075 : 0.033;
    return now;
  });
})();
