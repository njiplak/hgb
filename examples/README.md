# Remotion baseline

Reference renders from real Remotion, used to compare speed, memory and pixels
against `hgb` (`out/hgb`, built from the repository root). One workspace, so Remotion and its headless
browser are installed once.

## Compositions

All are 1920x1080 at 30 fps. They use no randomness, clock or network access;
text uses the Inter TTFs in `public/fonts/` (SIL OFL).

| ID | Frames | Covers |
| --- | --- | --- |
| `HelloMotion` | 150 | `Sequence`, `spring`, `interpolate`, gradients, rounded cards, shadows, opacity/translate/scale/rotate |
| `SlidesCaptions` | 300 | Flexbox, wrapped text, slides, progress bar, word-by-word captions, static holds |
| `HgbLaunch` | 1800 | A one-minute launch video for `hgb`: six 10-second chapters with wipes, cards, a typed terminal, a timeline strip and static holds |
| `MediaOverlay` | 300 | A clip in `<OffthreadVideo>`, an `<Img>`, inline `<svg>`, a lower third, captions, and an `<Audio>` mixed with the clip's sound |
| `SlidesCaptionsLong` | 5400 | The same slides repeated for 3 minutes; not part of `npm run bench` |

Each `SlidesCaptions` slide lasts 100 frames. Frames 48-99 of every slide are
identical (52 frames, 1.73 s), so the static ranges are 48-99, 148-199 and
248-299. The timing constants are in `src/02-slides-captions/SlidesCaptions.tsx`.

`HgbLaunch` mixes continuous motion with stretches that settle. Its fourth
chapter holds on purpose: frames 1080-1159 are identical (80 frames, 2.67 s).
The timing constants are in `src/03-hgb-launch/Holds.tsx`.

`MediaOverlay` needs media files that aren't in Git. `bun bench.mjs --media` in the repository root makes them
in `public/generated/`, with a built `out/hgb`: a clip (`SlidesCaptions` rendered by `hgb`, with a synthetic
tone), a picture (a frame of `HelloMotion`) and a WAV of chords. Without them, only `MediaOverlay` fails. Its
reference frames are made by `bun bench.mjs` in `out/media_frames/` and aren't part of `hgb verify`.

## Usage

```sh
npm install
npx remotion browser ensure   # download the headless browser once

npm run studio                # preview
npm run render:hello          # out/HelloMotion.mp4
npm run render:slides         # out/SlidesCaptions.mp4
npx remotion render HgbLaunch out/HgbLaunch.mp4
npx remotion render MediaOverlay out/MediaOverlay.mp4   # after bun bench.mjs --media
npm run render:slides-long    # out/SlidesCaptionsLong.mp4

# any other length
npx remotion render SlidesCaptionsLong out/long.mp4 --props='{"durationInSeconds":60}'
```

After the install and browser download, everything runs offline.

## Benchmark

`bun bench.mjs` in the repository root renders these compositions with Remotion and `hgb` in turns; that is
where the numbers in the main README come from, and it writes `baseline/comparison.json`. It also times the
trailer in `launch/` with `hgb` alone. The script
here measures Remotion alone and captures the reference frames:

```sh
npm run bench                 # macOS only; BENCH_RUNS=9 npm run bench for more runs
```

This overwrites `baseline/results.json` and the PNGs in
`baseline/frames/<composition>/frame-<NNNN>.png`. Close other heavy
apps first: on the same laptop, `HelloMotion` has taken anywhere from 2.3 s to
5.1 s depending on background load.

- `HelloMotion` and `SlidesCaptions` are rendered 5 times, `HgbLaunch` 3 times;
  `method.runsPerComposition` records the counts. The headline numbers come from the run
  with the median wall time; every run is listed under `runs`. Check
  `fastestWallMs` and `method.loadAverageAtStart` to judge how noisy a run was.
- For a speed comparison, run both renderers back to back on the same machine.
- `wallMs` covers CLI and browser startup, frame rendering and encoding. The
  bundle is built once beforehand and timed separately under `bundle`.
- `peakRssMb` is the peak summed RSS of Node, Chrome and FFmpeg, sampled about
  every 200 ms. Memory shared between processes is counted once per process, so
  it overstates physical use, and short spikes can be missed.
- `largestProcessRssMb` is the value from `/usr/bin/time -l`. It covers only the
  largest single process, so do not read it as Remotion's total.

Compare pixels against the PNGs, not frames decoded from the MP4s, which are
lossy.
