This is a Blood package (`package.blood` + `.blood` files): `hgb`, which renders Remotion and Motion Canvas projects to MP4 without a browser.

## Blood

Run `blood guide` for syntax/laws, `blood guide std` for typed stdlib signatures, and `blood guide list` for all topics.
Run this from the repository root after edits (all of them auto-sync disk; lint must report 0 findings):

```sh
blood check && blood lint && blood test
```

Tests bundle TypeScript with `bun`, so it has to be on `PATH`. Build the binary with
`blood build hgb.main --release --opt 3 --lto thin -o out/hgb`.

## hgb

`hgb guide` is the built-in documentation: start there to learn what is supported and how to use it.
`hgb guide list --json` lists the topics, and `hgb guide <topic> --json` returns one as `{"topic","summary","body"}`.
`hgb <command> --help` has the options, defaults and examples of a command.

## Layout

`workspace.blood` has three packages: `.` (`hgb`), `pkg/scene_layout` and `pkg/raster`.

| Path | Contents |
|---|---|
| `main.blood` | Arguments, commands and their `--help` |
| `src/guide.blood` | Text of `hgb guide` |
| `src/native.blood`, `src/paint.blood`, `src/pipeline.blood` | C services, fonts and painting, render threads |
| `pkg/scene_layout/` | `SIR1` decoder, flexbox and text layout (Remotion) |
| `pkg/raster/` | `DLR1` decoder, SIMD rasterizer, fonts, PNG, SSIM |
| `csrc/` | C bridges to QuickJS-NG, and the video encoder |
| `js/`, `js/mc/` | Remotion shim, Motion Canvas runtime, and their bundlers |
| `examples/`, `js/fixtures/` | Example compositions with reference frames, test projects |
| `docs/` | Binary formats and C interfaces |

## Rules

- When a flag, default, supported feature or error message changes, update `src/guide.blood`, the `--help` text in `main.blood` and `README.md` with it.
- `VERSION` in `main.blood` has to match `package.blood`; a test checks it.
- Don't commit `out/`, `node_modules/`, `.blood/`, videos or `.env` files, and keep machine-specific paths out of the repository.
