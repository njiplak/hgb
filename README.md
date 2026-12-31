# hgb

**Render Motion Canvas and Remotion videos without a browser.**

`hgb` is a programmatic video renderer written in [Blood](https://github.com/anomalyco/blood). It runs
your TypeScript scenes in an embedded QuickJS-NG, paints them with a SIMD 2D rasterizer and encodes
them with Apple's hardware encoder. No Chrome, no Node, no FFmpeg: one 2.9 MB native binary.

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
|  VideoToolbox H.264 + AudioToolbox AAC + muxer   |
+--------------------------------------------------+
                      v
                   out.mp4
```

## Benchmarks

Apple M5 (10 cores, 16 GB), 1920x1080 at 30 fps, wall time of the whole command.

| Video | Frames | hgb | Speed | Peak memory | Remotion 4.0.552 |
|---|---:|---:|---:|---:|---:|
| `HelloMotion` | 150 | **0.64 s** | 233 fps | 109 MB | 2.38 s, 2.2 GB |
| `SlidesCaptions` | 300 | **1.22 s** | 245 fps | 112 MB | 3.60 s, 2.3 GB |
| `SlidesCaptionsLong` | 5,400 | **19.9 s** | 272 fps | 113 MB | not measured |
| 33-minute, 11-scene Motion Canvas video, with AAC audio | 59,939 | **52.4 s** | 1,145 fps | 351 MB | n/a |

How to read this:

- The first two rows are medians of 5 runs, the last two are single runs. Both renderers start from a
  prebuilt bundle.
- The 33-minute video was rendered with `--vfr-holds`. Of its 59,939 frames, 13,221 were distinct; the
  rest repeat the frame before and aren't painted again. Videos that move all the time are slower.
- Memory is that of the `hgb` process; macOS encodes in a system service that isn't included. Remotion's
  is summed over Node, Chrome and FFmpeg, so shared pages count more than once.
- Files are larger than Remotion's: 1.7x and 2.1x for the first two rows. See `--bitrate` below.

Similarity to the original renderer, as SSIM (1.0 is identical):

| Reference | Keyframes | SSIM |
|---|---:|---:|
| Remotion examples in this repository | 9 | 0.9944 to 1.0000 |
| The 33-minute Motion Canvas video | 24 | 0.985 to 0.994 |

`hgb verify examples/src/index.ts` reproduces the first row; `bun bench.mjs` reproduces the example timings
(it needs the setup in [examples/README.md](examples/README.md)).

## Requirements

- macOS on Apple Silicon
- [Blood](https://github.com/anomalyco/blood) 0.0.27, to build
- [Bun](https://bun.sh) on your `PATH`, to bundle `.ts` and `.tsx` entry points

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

Run everything else from the repository root: `hgb` finds its bundler and fonts there.

```sh
# What is in a project?
./out/hgb list examples/src/index.ts

# Remotion: render a composition, or a single frame
./out/hgb render examples/src/index.ts HelloMotion -o out/hello.mp4
./out/hgb still  examples/src/index.ts HelloMotion 75 -o out/hello.png

# Motion Canvas: the project is a composition, and so is each scene
./out/hgb list   js/fixtures/mc/project.ts
./out/hgb render js/fixtures/mc/project.ts mc-fixture -o out/mc.mp4 --vfr-holds

# Compare keyframes with Remotion's own
./out/hgb verify examples/src/index.ts
```

| Option | Meaning |
|---|---|
| `--bitrate BPS` | Video bitrate, 8 Mbps by default and 100 Mbps at most. Flat, slide-like videos often look fine with much less |
| `--vfr-holds` | Store still stretches as long frames: faster and smaller, with a variable frame rate |
| `--audio PATH`, `--no-audio` | Replace or drop the sound track |
| `--props JSON` | Remotion input props |
| `--threads N` | Painting threads (default 2: the encoder is usually the bottleneck) |
| `--engine NAME` | `remotion` or `motion-canvas`, when detection from the entry point is wrong |

`hgb <command> --help` and `hgb guide cli` have the rest.

## What works

**Remotion**: `Composition`, `Sequence`, `AbsoluteFill`, `Folder`, `interpolate`, `spring`, `Easing`,
`useCurrentFrame`, `useVideoConfig`, `calculateMetadata`, input props; inline styles with block and flex
layout, absolute positioning, wrapped text, linear gradients, borders, rounded corners, shadows, opacity
and 2D transforms.

**Motion Canvas**: `Node`, `Layout`, `Rect`, `Circle`, `Line`, `Path`, `Txt`; signals, refs, tweens,
threads and flow control, easings, time events; gradients, dashes, arrows, shadows, clipping, blur, and
the project's audio.

## Limitations

- **macOS only.** Encoding uses VideoToolbox and AudioToolbox, and Motion Canvas text is measured with
  CoreText.
- **A subset of CSS and React.** No class names, stylesheets, images, video, SVG or canvas elements, and no
  state updates or effects: a frame has to follow from `useCurrentFrame()`. Remotion's `<Audio>` isn't
  supported; use `--audio`.
- **A subset of Motion Canvas.** No `Img`, `Video`, `Code` or `Latex`, no flex wrapping, and no gradients on
  lines or text. A fill set on the scene's `view` isn't painted: use a full-size `Rect`, or the background in
  the project's settings. Transitions between scenes aren't supported.
- **Known fonts only.** Remotion text is always Inter. Motion Canvas has a sans-serif (Inter, or
  `--sans-font`), a monospace (JetBrains Mono if installed, otherwise Courier New) and a serif family (STIX
  Two Text).
- **H.264 in MP4 only.**

Most unsupported features stop the render with an error instead of drawing something else.

## Development

```sh
blood check
blood lint
blood test --release
```

- [docs/CONTRACT.md](docs/CONTRACT.md): the architecture, the `SIR1` scene format and the C bridges
- [docs/MOTION_CANVAS_CONTRACT.md](docs/MOTION_CANVAS_CONTRACT.md): the `DLR1` draw list, fonts and audio
- `csrc/test_*.c`: standalone checks of the C code; each file starts with its build command

## License

[MIT](LICENSE). Third-party parts:

- [QuickJS-NG](https://github.com/quickjs-ng/quickjs), MIT: [vendor/quickjs/LICENSE](vendor/quickjs/LICENSE)
- [Inter](https://github.com/rsms/inter), SIL Open Font License 1.1:
  [assets/fonts/InterVariable-OFL.txt](assets/fonts/InterVariable-OFL.txt)

`hgb` isn't affiliated with Remotion or Motion Canvas. The Remotion examples depend on Remotion, which has
its own license.
