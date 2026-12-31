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

Three Remotion compositions from [examples/](examples/), 1920x1080 at 30 fps, rendered by Remotion 4.0.552
and by `hgb` in turns, in one session. Every number is a median with its (min–max), and
`bun bench.mjs` repeats all of them. They were measured with hgb 0.1.0, in H.264. Raw data: [examples/baseline/comparison.json](examples/baseline/comparison.json).

### Render time

Wall time of the whole command, from a prebuilt bundle, in seconds:

| Video | Remotion, default | Remotion, `--concurrency=10` | `hgb`, constant 30 fps | `hgb --vfr-holds` |
|---|---:|---:|---:|---:|
| `HelloMotion`, 150 frames | 2.38 (2.35–2.57) | 2.64 (2.06–2.79) | 0.67 (0.65–0.68) | 0.65 (0.64–0.67) |
| `SlidesCaptions`, 300 frames | 3.59 (3.57–3.70) | 2.48 (2.41–2.54) | 1.22 (1.21–1.22) | 0.59 (0.58–0.61) |
| `HgbLaunch`, 1,800 frames | 18.52 (18.50–18.72) | 12.41 (11.81–14.84) | 6.75 (6.75–6.76) | 5.66 (5.66–5.67) ¹ |

- **Constant 30 fps is the fair comparison**, since Remotion writes that too. There `hgb` is 2.7 to 3.6 times
  as fast as Remotion's default, and 1.8 times as fast on `HgbLaunch` when Remotion may use all ten cores.
- `--vfr-holds` stores a still stretch as a few long frames instead of encoding every frame. It changes the
  timing of the samples in the file, which some editors dislike. It gains nothing on `HelloMotion`, which
  never stands still; 171 of 300 frames of `SlidesCaptions` and 304 of 1,800 of `HgbLaunch` are held.
- ¹ At the size-matched bitrate described below. Bitrate made no difference to the speed of `hgb`.

### Bundling, and the two together

Remotion's bundler serves a whole browser app; `hgb` bundles only your code and small replacements for
React and Remotion.

| Step, in seconds | Remotion, no cache | Remotion, webpack cache | `hgb` |
|---|---:|---:|---:|
| Bundle | 3.26 (3.22–3.36) | 1.05 (1.04–1.12) | 0.03 (0.02–0.04) |
| Bundle + render `HelloMotion` | 5.64 | 3.43 | 0.70 |
| Bundle + render `SlidesCaptions` | 6.85 | 4.64 | 1.24 |
| Bundle + render `HgbLaunch` | 21.78 | 19.57 | 6.78 |

The last three rows add the medians, with Remotion's default concurrency and `hgb` at 30 fps. As a check,
`HelloMotion` was also timed from the `.ts` file to the MP4 in one command: 5.61 (5.45–5.85) for Remotion
without its cache, 0.68 (0.68–0.69) for `hgb`.

### File size and quality

**Remotion compresses better.** Its default is x264 at CRF 18; `hgb` uses Apple's hardware encoder with a
bitrate target. The SSIM here compares keyframes decoded from the MP4s with Remotion's lossless PNGs
(1.0 is identical), as median and lowest:

| Video | Encoder | Size | Average bitrate | SSIM |
|---|---|---:|---:|---:|
| `HelloMotion` | Remotion | 0.68 MB | 1,083 kbps | 0.9974, lowest 0.9970 |
| | `hgb` | 1.18 MB | 1,882 kbps | 0.9940, lowest 0.9938 |
| `SlidesCaptions` | Remotion | 0.89 MB | 709 kbps | 0.9995, lowest 0.9992 |
| | `hgb` | 1.83 MB | 1,461 kbps | 0.9963, lowest 0.9955 |
| | `hgb --vfr-holds` | 1.49 MB | 1,189 kbps | 0.9963, lowest 0.9955 |
| `HgbLaunch` | Remotion | 3.61 MB | 481 kbps | 0.9992, lowest 0.9972 |
| | `hgb` | 9.61 MB | 1,281 kbps | 0.9952, lowest 0.9900 |
| | `hgb --bitrate 481227` | 3.54 MB | 473 kbps | 0.9945, lowest 0.9893 |
| | `hgb --bitrate 481227 --vfr-holds` | 3.51 MB | 468 kbps | 0.9944, lowest 0.9893 |

- By default, files of `hgb` are 1.7 to 2.7 times as large. The 8 Mbps default is a target that these flat
  pictures never reach; footage-like scenes would, at about 60 MB per minute.
- Most of the SSIM gap comes from how `hgb` paints, not from its encoder. Against its own lossless frames,
  the `hgb` MP4 of `HgbLaunch` scores 0.9995, and 0.9985 at the matched size.
- Remotion's hardware encoder (`--hardware-acceleration=required`) didn't change its time on
  `SlidesCaptions`: 3.61 s, with a 3.68 MB file.

### Memory

Peak resident memory, in MB:

| Video | Remotion, all processes | Remotion, largest process | `hgb` | Encoder service |
|---|---:|---:|---:|---:|
| `HelloMotion` | 2,201 | 736 | 111 | 19 |
| `SlidesCaptions` | 2,266 | 739 | 114 | 21 |
| `HgbLaunch` | 2,402 | 750 | 161 | 21 |

Neither Remotion number is exact: the sum over Node, Chrome and FFmpeg counts shared pages once per process,
and the largest process leaves out the others. `hgb` is one process, but macOS encodes for it in
`VTEncoderXPCService`, which its number omits; the last column is what that service held. Sums and the
service were sampled every 200 ms, so short peaks can be missed.

### Accuracy

`hgb verify examples/src/index.ts` compares 17 painted frames with Remotion's own PNGs, before any video
encoding:

| Composition | Keyframes | SSIM | Mean color error, of 255 |
|---|---:|---:|---:|
| `HelloMotion` | 4 | 0.9944–0.9978 | 0.25–0.54 |
| `SlidesCaptions` | 5 | 0.9957–1.0000 | 0.00–0.62 |
| `HgbLaunch` | 8 | 0.9927–0.9978 | 0.25–0.66 |
| All | 17 | median 0.9958 | |

The lowest is frame 150 of `HgbLaunch`, at **0.9927**. The differences are mostly at the edges of letters,
where single pixels can be far off. `hgb` imitates how Chrome on macOS thickens text with constants fitted
to Inter. The MP4s also go through a BT.709 color conversion, which these PNGs don't.

### Method and caveats

- Apple M5, 10 cores, 16 GB, macOS 27.2, on battery; Node 26.15.1, Bun 1.4.5, Blood 0.0.27. One machine:
  yours will give other numbers.
- 5 rounds for the short videos and 3 for the rest. Each round runs every variant once, in the reverse order
  of the round before, with 4 s pauses. The load average was 3.4 at the start and 4.3 at the end.
- An earlier session with 0.5 s pauses is not used. Remotion slowed down in the course of it, to 22.0 s for
  `HgbLaunch` against 6.8 s for `hgb`, which would have flattered `hgb`.
- Remotion ran with its defaults (concurrency 5 here, JPEG frames, CRF 18), `hgb` with 2 painting threads.
- The three compositions use only what `hgb` supports, and `hgb` was tuned against the first two. They are
  text and flat shapes; they say nothing about footage, images or 3D.
- HEVC and `--quality`, new in 0.2.0, aren't benchmarked here either.
- Motion Canvas isn't benchmarked here.

### Where Remotion and Motion Canvas still win

- **Everything a browser can draw**: full CSS and SVG, canvas, WebGL, Lottie, files from the web. `hgb`
  supports a [subset](#what-works), and text only looks almost the same.
- **Live preview** in Remotion Studio and the Motion Canvas editor. `hgb` has no preview.
- **Platforms**: Linux, Windows, and Lambda for Remotion. `hgb` runs on Apple Silicon Macs only.
- **Compression**: x264 gives better pictures at the same size, and Remotion has more codecs and formats.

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

It is much heavier than the benchmarked videos, with projected 3D and large glows. On an Apple M5 its
1,261 frames take about 20 s (62 to 64 fps), and memory peaks at around 400 MB.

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
