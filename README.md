# hgb

**Render Motion Canvas and Remotion videos without a browser.**

`hgb` is a programmatic video renderer written in [Blood](https://github.com/anomalyco/blood). It runs
your TypeScript scenes in an embedded QuickJS-NG, paints them with a SIMD 2D rasterizer and encodes
them with Apple's hardware encoder. No Chrome, no Node, no FFmpeg: one 3 MB native binary.

The name is short for hemoglobin, the pigment that gives blood its color.

```text
 Remotion .tsx                 Motion Canvas .tsx
      |                                |
      |  bun: bundle + native shims    |
      v                                v
+--------------------------------------------------+
|            QuickJS-NG (embedded, C)              |
+--------------------------------------------------+
      |                                |
      v  SIR1: styled node tree        v  DLR1: draw list
+--------------------+                 |
| flexbox and text   |                 |
| layout (Blood)     |                 |
+--------------------+                 |
      |                                |
      +---------------+----------------+
                      v
+--------------------------------------------------+
|       SIMD rasterizer (Blood), N threads         |
|     identical frames are detected and skipped    |
+--------------------------------------------------+
                      v
+--------------------------------------------------+
|  VideoToolbox H.264/HEVC + AudioToolbox + muxer  |
+--------------------------------------------------+
                      v
                   out.mp4
```

## Benchmarks

Four Remotion compositions from [examples/](examples/), 1920x1080 at 30 fps, rendered by Remotion 4.0.552
and by `hgb` 0.2.0 in turns, in one session, and a Motion Canvas trailer rendered by `hgb` alone. Times are
medians with their (min–max), and `bun bench.mjs` repeats all of them. Raw data:
[examples/baseline/comparison.json](examples/baseline/comparison.json).

### Render time

Wall time of the whole command, from a prebuilt bundle, in seconds. HEVC is `--codec hevc --quality 0.65`:

| Video | Remotion, default | Remotion, `--concurrency=10` | `hgb`, H.264 | `hgb`, HEVC |
|---|---:|---:|---:|---:|
| `HelloMotion`, 150 frames | 2.35 (2.33–2.38) | 2.11 (2.10–2.13) | 0.66 (0.65–0.66) | 0.68 (0.68–0.68) |
| `SlidesCaptions`, 300 frames | 3.59 (3.55–3.60) | 2.47 (2.42–2.47) | 1.21 (1.21–1.21) | 1.25 (1.25–1.25) |
| `HgbLaunch`, 1,800 frames | 18.52 (18.51–18.71) | 11.86 (11.72–12.10) | 6.86 (6.85–6.86) | 7.09 (7.09–7.09) |
| `MediaOverlay`, 300 frames | 6.48 (6.39–6.69) | 6.42 (6.32–6.56) | 1.34 (1.33–1.35) | 1.38 (1.38–1.38) |

All of these have a constant 30 fps, which is the fair comparison, since Remotion writes that too. With H.264,
`hgb` is 2.7 to 3.6 times as fast as Remotion's default on the first three videos, and 1.7 to 3.2 times as
fast when Remotion may use all ten cores.

**`MediaOverlay`** has an `<OffthreadVideo>`, an `<Img>`, inline `<svg>` and two sounds, and there `hgb` is 4.8
times as fast with either concurrency. The clip under it is itself a render of `SlidesCaptions` by `hgb`, so
this is a test of the media pipeline and not of camera footage.

`--vfr-holds` stores a still stretch as a few long frames instead of encoding every frame. It changes the
timing of the samples in the file, which some editors dislike, and Remotion has no counterpart to it:

| Video | Constant 30 fps | `--vfr-holds` | Held frames |
|---|---:|---:|---:|
| `HelloMotion`, H.264 | 0.66 (0.65–0.66) | 0.65 (0.65–0.65) | 0 of 150 |
| `SlidesCaptions`, H.264 | 1.21 (1.21–1.21) | 0.58 (0.58–0.58) | 171 of 300 |
| `HgbLaunch`, HEVC | 7.09 (7.09–7.09) | 5.95 (5.95–5.96) | 304 of 1,800 |

### Bundling, and the two together

Remotion's bundler serves a whole browser app; `hgb` bundles only your code and small replacements for
React and Remotion.

| Step, in seconds | Remotion, no cache | Remotion, webpack cache | `hgb` |
|---|---:|---:|---:|
| Bundle | 3.30 (3.28–3.39) | 1.03 (1.02–1.06) | 0.02 (0.02–0.02) |
| Bundle + render `HelloMotion` | 5.65 | 3.39 | 0.68 |
| Bundle + render `SlidesCaptions` | 6.89 | 4.63 | 1.23 |
| Bundle + render `HgbLaunch` | 21.82 | 19.56 | 6.88 |
| Bundle + render `MediaOverlay` | 9.78 | 7.52 | 1.36 |

The rows below the first add the medians, with Remotion's default concurrency and `hgb` in H.264 at 30 fps. As a
check, `HelloMotion` was also timed from the `.ts` file to the MP4 in one command: 5.30 (5.27–5.35) for
Remotion without its cache, 0.67 (0.66–0.67) for `hgb`.

### File size and quality

**Remotion's pictures are closer to its own lossless frames in every row.** Its default is x264 at CRF 18; `hgb`
uses Apple's hardware encoder. The SSIM here compares keyframes decoded from the MP4s with Remotion's lossless
PNGs (1.0 is identical), as median and lowest:

| Video | Encoder | Size | Average bitrate | SSIM |
|---|---|---:|---:|---:|
| `HelloMotion` | Remotion | 0.68 MB | 1,083 kbps | 0.9974, lowest 0.9970 |
| | `hgb`, H.264 | 1.18 MB | 1,882 kbps | 0.9940, lowest 0.9938 |
| | `hgb`, HEVC | 0.30 MB | 474 kbps | 0.9936, lowest 0.9933 |
| `SlidesCaptions` | Remotion | 0.89 MB | 709 kbps | 0.9995, lowest 0.9992 |
| | `hgb`, H.264 | 1.83 MB | 1,461 kbps | 0.9963, lowest 0.9955 |
| | `hgb`, H.264, `--vfr-holds` | 1.49 MB | 1,189 kbps | 0.9963, lowest 0.9955 |
| | `hgb`, HEVC | 0.73 MB | 582 kbps | 0.9954, lowest 0.9947 |
| `HgbLaunch` | Remotion | 3.61 MB | 481 kbps | 0.9992, lowest 0.9972 |
| | `hgb`, H.264 | 9.62 MB | 1,283 kbps | 0.9953, lowest 0.9922 |
| | `hgb`, H.264, `--bitrate 481227` | 3.54 MB | 473 kbps | 0.9947, lowest 0.9914 |
| | `hgb`, HEVC | 2.79 MB | 372 kbps | 0.9948, lowest 0.9914 |
| | `hgb`, HEVC, `--vfr-holds` | 2.61 MB | 348 kbps | 0.9948, lowest 0.9914 |
| `MediaOverlay` | Remotion | 1.96 MB | 1,564 kbps | 0.9994, lowest 0.9989 |
| | `hgb`, H.264 | 3.42 MB | 2,736 kbps | 0.9981, lowest 0.9976 |
| | `hgb`, HEVC | 1.24 MB | 994 kbps | 0.9969, lowest 0.9965 |

- In H.264, files of `hgb` are 1.7 to 2.7 times as large as Remotion's. The 8 Mbps default is a target that
  these flat pictures never reach; footage-like scenes would, at about 60 MB per minute.
- In HEVC they are 18 to 56% smaller than Remotion's x264 files. That compares two codecs at different
  quality, not two encoders: Remotion can write HEVC too, which wasn't measured, and fewer players open it.
- Most of the SSIM gap comes from how `hgb` paints, not from its encoder. Against its own lossless frames,
  `HgbLaunch` scores 0.9995 in H.264 at the default bitrate, 0.9986 at the matched size and 0.9987 in HEVC.
- Every file of `MediaOverlay`, by Remotion or `hgb`, has 300 video frames and stereo AAC at 48 kHz, equally loud (-17.1 dBFS RMS).
- Remotion's hardware encoder (`--hardware-acceleration=required`) didn't make `SlidesCaptions` faster:
  3.62 s (3.59–3.64), with a 3.68 MB file and an SSIM of 0.9999.

### Motion Canvas trailer

[examples/launch/](examples/launch/): 42 s, 1,261 frames of projected 3D, large glows and an AAC soundtrack.
Motion Canvas itself renders in an open browser tab and wasn't timed, so this says nothing about a speedup.

| Encoder | Time | Frames per second | Peak memory of `hgb` | Size | SSIM against own frames |
|---|---:|---:|---:|---:|---:|
| H.264, `--bitrate 6000000` | 19.35 s (19.24–19.46) | 65.2 | 386 MB (384–387) | 32.01 MB | 0.9973, lowest 0.9948 |
| HEVC, `--quality 0.65` | 19.66 s (19.56–20.25) | 64.2 | 386 MB (382–387) | 9.00 MB | 0.9923, lowest 0.9871 |

HEVC is 72% smaller here, but loses more of the picture. These scores measure only
the loss in the encoder, on 7 frames; they can't be compared with the SSIM in the other tables.

### Memory

Median peak of resident memory, in MB. `hgb` is in H.264; HEVC was within 2 MB of it:

| Video | Remotion, all processes | Remotion, largest process | `hgb` | Encoder service | Decoder service |
|---|---:|---:|---:|---:|---:|
| `HelloMotion` | 2,203 | 736 | 111 | 29 | not used |
| `SlidesCaptions` | 2,257 | 739 | 115 | 31 | not used |
| `HgbLaunch` | 2,407 | 750 | 148 | 31 | not used |
| `MediaOverlay` | 4,659 | 1,344 | 211 | 30 | 79 |
| Motion Canvas trailer | | | 386 | 31 | not used |

- Neither Remotion number is exact: the sum over Node, Chrome and FFmpeg counts shared pages once per process,
  and the largest process leaves out the others. On `MediaOverlay` they also varied a lot, from 3,564 to
  4,791 MB and from 695 to 1,534 MB.
- `hgb` is one process, but macOS encodes and decodes for it in `VTEncoderXPCService` and
  `VTDecoderXPCService`, which its number omits. Add the last two columns to it for a fairer total.
- These services are shared with other programs, and held 10 MB (encoder) and 26 to 36 MB (decoder) before
  the runs. The columns show everything they held.
- Sums and services were sampled about every 200 ms, so short peaks can be missed.

### Accuracy

`hgb verify examples/src/index.ts` compares 17 painted frames with Remotion's own PNGs, before any video
encoding. `bench.mjs` does the same for 4 frames of `MediaOverlay`, whose media isn't in Git:

| Composition | Keyframes | SSIM | Mean color error, of 255 |
|---|---:|---:|---:|
| `HelloMotion` | 4 | 0.9944–0.9978 | 0.25–0.54 |
| `SlidesCaptions` | 5 | 0.9957–1.0000 | 0.00–0.62 |
| `HgbLaunch` | 8 | 0.9927–0.9978 | 0.25–0.66 |
| All of `hgb verify` | 17 | median 0.9958 | |
| `MediaOverlay` | 4 | 0.9981–0.9994 | 1.57–1.81 |

The lowest is frame 150 of `HgbLaunch`, at **0.9927**. The differences are mostly at the edges of letters,
where single pixels can be far off. `hgb` imitates how Chrome on macOS thickens text with constants fitted
to Inter. `MediaOverlay` has the largest color error, although its SSIM is high: SSIM looks at brightness
and structure, and hardly notices a small shift in color. The MP4s also go through a BT.709 color
conversion, which these PNGs don't.

### Method and caveats

- Apple M5, 10 cores, 16 GB, macOS 27.2, on battery; Node 26.15.1, Bun 1.4.5, Blood 0.0.27. One machine:
  yours will give other numbers.
- 5 rounds for `HelloMotion` and `SlidesCaptions`, 3 for the rest. Each round runs every variant once, in the
  reverse order of the round before, with 4 s pauses, so that heat and other programs reach all of them.
- The machine wasn't idle: a browser and an editor were open. The load average was 4.2 at the start and
  3.2 at the end, which includes the benchmark itself.
- Remotion ran with its defaults (concurrency 5 here, JPEG frames, CRF 18), `hgb` with 2 painting threads.
- The compositions use only what `hgb` supports, and `hgb` was tuned against the first two. They are mostly
  text and flat shapes, and say nothing about camera footage.
- SSIM is measured on 4 to 8 keyframes per video, not on every frame.

### Where Remotion and Motion Canvas still win

- **Everything a browser can draw**: full CSS and SVG, canvas, WebGL, Lottie, files from the web. `hgb`
  supports a [subset](#what-works), and text only looks almost the same.
- **Live preview** in Remotion Studio and the Motion Canvas editor. `hgb` has no preview.
- **Platforms**: Linux, Windows, and Lambda for Remotion. `hgb` runs on Apple Silicon Macs only.
- **H.264 compression**: x264 gives better pictures at the same size, and Remotion has more codecs and formats.

## Requirements

- macOS 15 or later on Apple Silicon
- [Blood](https://github.com/anomalyco/blood) 0.0.27, only to build from source
- [Bun](https://bun.sh) on your `PATH`, to bundle `.ts` and `.tsx` entry points

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/njiplak/hgb/main/install.sh | sh
```

This downloads the latest release, checks its SHA-256, installs it in `~/.hgb` and links `~/.local/bin/hgb`.

To build it yourself instead, which needs the Blood compiler:

```sh
git clone https://github.com/njiplak/hgb.git
cd hgb
sh install.sh --from-source
```

`sh install.sh --help` lists the options, such as `--prefix` and `--version`.

An installed `hgb` runs from any folder. It looks for its bundler and fonts in `$HGB_HOME` if that is set,
then in the current folder if it is a checkout of this repository, then in `../share/hgb` next to the program.

## Build

```sh
git clone https://github.com/njiplak/hgb.git
cd hgb
blood build hgb.main --release --opt 3 --lto thin -o out/hgb
```

## Quickstart

The documentation is built into the binary, so it works offline and from any folder:

```sh
./out/hgb guide              # start here: quickstart, workflow, key flags
./out/hgb guide list         # all topics: remotion, motion-canvas, cli, troubleshooting, ...
./out/hgb render --help      # options, defaults and examples of a command
```

Scripts and AI agents can add `--json` to `hgb guide <topic>` and `hgb guide list`.

The examples below use projects of this repository, so run them from its root. For your own project, pass
the path of its entry point, from any folder.

```sh
# What is in a project?
./out/hgb list examples/src/index.ts

# Remotion: render a composition, or a single frame
./out/hgb render examples/src/index.ts HelloMotion -o out/hello.mp4
./out/hgb render examples/src/index.ts HgbLaunch -o out/launch.mp4   # one minute, 1,800 frames
./out/hgb still  examples/src/index.ts HelloMotion 75 -o out/hello.png

# Motion Canvas: the project is a composition, and so is each scene
./out/hgb list   js/fixtures/mc/project.ts
./out/hgb render js/fixtures/mc/project.ts mc-fixture -o out/mc.mp4 --vfr-holds

# HEVC at constant quality: much smaller files for flat graphics
./out/hgb render examples/src/index.ts HgbLaunch --codec hevc --quality 0.65 -o out/launch-hevc.mp4

# Compare 17 keyframes with Remotion's own
./out/hgb verify examples/src/index.ts
```

[examples/launch/](examples/launch/) is a 42-second launch trailer in Motion Canvas, with 3D polygons projected
in TypeScript and a generated soundtrack. With `hgb` installed, from the root of this repository:

```sh
bun examples/launch/make-audio.mjs out/hgb-launch-audio.wav
hgb render examples/launch/project.ts hgb-launch --audio out/hgb-launch-audio.wav --bitrate 6000000 -o out/hgb-launch-trailer.mp4
```

It is much heavier per frame than the Remotion examples: see [its numbers](#motion-canvas-trailer).

| Option | Meaning |
|---|---|
| `--codec h264\|hevc` | H.264 by default. HEVC makes much smaller files of flat graphics, but fewer players open it |
| `--quality Q` | Constant quality from 0.01 to 0.90 instead of a bitrate (default 0.65 with `--codec hevc`). Higher values are refused, to protect the hardware encoder |
| `--bitrate BPS` | Video bitrate, a target of 8 Mbps by default and 100 Mbps at most. Flat, slide-like videos often look fine with much less |
| `--vfr-holds` | Store still stretches as long frames: faster and smaller, with a variable frame rate |
| `--audio PATH`, `--no-audio` | Replace or drop all sound of the project |
| `--font PATH` | A TTF for Motion Canvas text that names it in `fontFamily`; repeat it for more. Remotion projects use `loadFont()` |
| `--props JSON` | Remotion input props |
| `--threads N` | Painting threads (default 2: the encoder is usually the bottleneck) |
| `--engine NAME` | `remotion` or `motion-canvas`, when detection from the entry point is wrong |

`hgb <command> --help` and `hgb guide cli` have the rest.

## What works

**Remotion**: `Composition`, `Sequence`, `AbsoluteFill`, `Folder`, `interpolate`, `spring`, `Easing`,
`useCurrentFrame`, `useVideoConfig`, `calculateMetadata`, input props; inline styles with block and flex
layout, absolute positioning, wrapped text, linear gradients, borders, rounded corners, shadows, opacity
and 2D transforms. Also:

- `<Img>` with PNG, JPEG, WebP and BMP files, and `objectFit`
- `<Video>` and `<OffthreadVideo>` with H.264 and HEVC files, decoded in hardware without FFmpeg
- `<Audio>`, and the sound of videos: any number of clips with trims, loops and changing volume, mixed into
  one AAC track
- inline `<svg>` with paths, basic shapes, groups, strokes, dashes and transforms
- your own TTF files through `loadFont()` of `@remotion/fonts`, variable fonts included

**Motion Canvas**: `Node`, `Layout`, `Rect`, `Circle`, `Line`, `Path`, `Txt`, `Img`, `Video`; signals, refs, tweens,
threads and flow control, easings, time events; gradients, dashes, arrows, shadows, clipping, blur; the
project's audio mixed with that of its videos; and your own TTF files with `--font`.

## Limitations

- **macOS 15 or later on Apple Silicon only.** Encoding uses VideoToolbox and AudioToolbox, and Motion Canvas text is measured with
  CoreText.
- **A subset of CSS and React.** Inline styles only: no `className`, stylesheets or canvas elements, and no
  state updates or effects: a frame has to follow from `useCurrentFrame()`.
- **A subset of SVG.** Gradients, patterns, `<text>`, `<filter>`, masks and clip paths are refused.
- **Local media only.** Remote URLs are refused. The EXIF orientation of photos is ignored. Sound with a
  `playbackRate` other than 1 is left out, with a note.
- **A subset of Motion Canvas.** No `Code` or `Latex`, no flex wrapping, and no gradients on
  lines or text. Transitions between scenes aren't supported.
- **Fonts come from files.** Text whose font isn't loaded is Inter in Remotion. Motion Canvas then has a
  sans-serif (Inter, or `--sans-font`), a monospace (JetBrains Mono if installed, otherwise Courier New) and a
  serif family (STIX Two Text). Google Fonts have to be downloaded first.
- **H.264 or HEVC in MP4 only.**

Most unsupported features stop the render with an error instead of drawing something else.

## Development

```sh
blood check
blood lint
blood test --release
```

- [docs/CONTRACT.md](docs/CONTRACT.md): the architecture, the `SIR1` scene format and the C bridges
- [docs/MOTION_CANVAS_CONTRACT.md](docs/MOTION_CANVAS_CONTRACT.md): the `DLR1` draw list, fonts and audio
- [docs/V02_CONTRACT.md](docs/V02_CONTRACT.md): images, video, SVG, custom fonts, HEVC and the audio mixer
- `csrc/test_*.c`: standalone checks of the C code; each file starts with its build command

## License

[MIT](LICENSE). Third-party parts:

- [QuickJS-NG](https://github.com/quickjs-ng/quickjs), MIT: [vendor/quickjs/LICENSE](vendor/quickjs/LICENSE)
- [Inter](https://github.com/rsms/inter), SIL Open Font License 1.1:
  [assets/fonts/InterVariable-OFL.txt](assets/fonts/InterVariable-OFL.txt)

`hgb` isn't affiliated with Remotion or Motion Canvas. The Remotion examples depend on Remotion, which has
its own license.
