# Motion Canvas: vector draw list, fonts and audio (`DLR1`)

How `hgb` renders Motion Canvas projects. Remotion scenes go through `SIR1` and a layout pass
([CONTRACT.md](CONTRACT.md)); Motion Canvas scenes are laid out in JavaScript and reach the rasterizer
directly as `DLR1`.

| Part | Paths | Role |
|---|---|---|
| Runtime and C bridge | `js/mc/`, `csrc/mc_bridge.*` | Runs scene generators in QuickJS-NG, measures text with CoreText, emits `DLR1` |
| Decoder and vector rasterizer | `pkg/raster/` | Decodes `DLR1`; paths, dashes, arrows, glows, clips, blurs, several font families |
| Audio and variable frame rate | `csrc/video_enc.*` | AAC track and long samples for held frames |

---

## 1. Local Font Registry (Shared between `mc_bridge` CoreText & `pkg/raster` FontAtlas)

| `family_id` | Family | Default Files on macOS |
|---|---|---|
| `0` | Sans (`Inter`) | `assets/fonts/InterVariable.ttf` for weights 400 to 800 (`--sans-font` replaces it; Remotion keeps its three static Inter files) |
| `1` | Mono (`JetBrains Mono`) | `{Regular,Medium,SemiBold,Bold}` of `JetBrainsMonoNLNerdFont`, `JetBrainsMonoNL`, `JetBrainsMonoNerdFont` or `JetBrainsMono`, from `~/Library/Fonts` or `/Library/Fonts` (fallback: `Courier New.ttf`, `Courier New Bold.ttf`) |
| `2` | Math Serif (`STIX Two Text` / `Georgia`) | `/System/Library/Fonts/Supplemental/STIXTwoText.ttf`, `STIXTwoText-Italic.ttf` (fallback: `Georgia.ttf`, `Georgia Italic.ttf`) |

- `font_style`: `0 = Normal`, `1 = Italic`.
- `font_weight`: `u16` (`400`, `500`, `600`, `700`, `800`). Face matching picks the closest registered weight for `(family_id, font_style)` (falling back to Normal if Italic is not registered for that family). Of two equally close weights, the heavier one wins.
- Variable fonts: `wght` is the registered weight, and `opsz` is the font size in whole pixels, clamped to the axis. Both sides must do the same, or measured and painted widths differ.
- Characters a face lacks: first the base letter plus its combining mark (`≠` is `=` and a slash), then the other registered faces.

---

## 2. Binary DrawList Format (`DLR1`, Little-Endian)

Emitted by `csrc/mc_bridge.c` and decoded directly into `raster.DrawList` by `pkg/raster/src/dlr1.blood`.

> **Determinism rule:** Canonicalize `-0.0` to `+0.0` and NaN to `0x7fc00000` so visually identical frames produce **byte-for-byte identical** `DLR1` buffers for O(1) static-hold skipping.

### Header (20 bytes)
| Offset | Type | Meaning |
|---|---|---|
| `0..4` | `[u8; 4]` | Magic ASCII `"DLR1"` (`0x44, 0x4C, 0x52, 0x31`) |
| `4..6` | `u16` | Version = `1` |
| `6..8` | `u16` | Flags = `0` |
| `8..12` | `u32` | Canvas width (e.g. `1920`) |
| `12..16` | `u32` | Canvas height (e.g. `1080`) |
| `16..20` | `u32` | `cmd_count` |

### Commands (`cmd_count` sequential records, each starts with `tag: u8`)

All coordinates are top-left `(0, 0)`, `+x` right, `+y` down in pixels. All colors are packed RGBA8888 `(R << 24) | (G << 16) | (B << 8) | A` (`0` = none/transparent).

1. **`tag = 1` (`PushLayer`)** — 37 bytes after tag:
   - `opacity: f32`, `has_transform: u8` (`0`/`1`), `cx, cy, m00, m01, m10, m11, tx, ty: f32`
   - Affine transform relative to `(cx, cy)`: `x' = cx + m00*(x-cx) + m01*(y-cy) + tx`, `y' = cy + m10*(x-cx) + m11*(y-cy) + ty`.
2. **`tag = 2` (`PopLayer`)** — 0 bytes after tag.
3. **`tag = 3` (`BoxShadow`)** — 40 bytes after tag:
   - `x, y, w, h, radius, dx, dy, blur, spread: f32`, `color: u32`
4. **`tag = 4` (`FillRect`)** — 24 bytes after tag:
   - `x, y, w, h, radius: f32`, `color: u32`
5. **`tag = 5` (`FillLinearGradient`)** — `25 + stop_count * 8` bytes after tag:
   - `x, y, w, h, radius, angle_deg: f32`, `stop_count: u8`, then `stop_count` × (`pos: f32`, `color: u32`)
6. **`tag = 6` (`StrokeRect`)** — 28 bytes after tag:
   - `x, y, w, h, radius, border_width: f32`, `color: u32`
7. **`tag = 7` (`TextRunEx`)** — `53 + text_len` bytes after tag:
   - `x: f32`, `y_baseline: f32`, `font_size: f32`, `letter_spacing: f32`
   - `font_family: u8` (`0=Sans, 1=Mono, 2=Math`), `font_style: u8` (`0=Normal, 1=Italic`), `font_weight: u16`
   - `color: u32` (fill, `0` = none)
   - `stroke_color: u32` (`0` = none), `stroke_width: f32`, `stroke_first: u8` (`0` or `1`)
   - `shadow_blur: f32`, `shadow_dx: f32`, `shadow_dy: f32`, `shadow_color: u32` (`0` = none)
   - `text_len: u32`, followed by `text_len` UTF-8 bytes
8. **`tag = 8` (`FillRadialGradient`)** — `46 + stop_count * 8` bytes after tag:
   - `x, y, w, h, radius: f32`, `is_circle: u8` (`0 = rounded rect`, `1 = ellipse inside x..x+w, y..y+h`)
   - `cx0, cy0, r0, cx1, cy1, r1: f32` (canvas pixel coords)
   - `stop_count: u8`, then `stop_count` × (`pos: f32`, `color: u32`)
9. **`tag = 9` (`FillCircle`)** — 45 bytes after tag:
   - `cx, cy, rx, ry, start_angle_deg, end_angle_deg: f32` (clockwise degrees from `+X`; if `|end - start| >= 360.0`, full ellipse)
   - `closed: u8` (`1` = pie sector through `(cx, cy)`, `0` = chord)
   - `color: u32`
   - `shadow_blur: f32`, `shadow_dx: f32`, `shadow_dy: f32`, `shadow_color: u32`
10. **`tag = 10` (`StrokeCircle`)** — `51 + dash_count * 4` bytes after tag:
    - `cx, cy, rx, ry, start_angle_deg, end_angle_deg: f32`
    - `closed: u8` (`1` = close partial arc through center back to start, `0` = open arc)
    - `line_cap: u8` (`0 = Butt, 1 = Round, 2 = Square`)
    - `line_width: f32`, `color: u32`
    - `shadow_blur: f32`, `shadow_dx: f32`, `shadow_dy: f32`, `shadow_color: u32`
    - `dash_count: u8`, then `dash_count` × `f32`
    - Dashes start at `start_angle_deg` and run clockwise. A mirrored dashed circle is sent as a `PathCmd` instead.
11. **`tag = 11` (`PathCmd`)** — `40 + dash_count * 4 + point_count * 8` bytes after tag:
    - `flags: u8` (Bit 0: `closed`, Bit 1: `stroke_first`, Bit 2: `start_arrow`, Bit 3: `end_arrow`)
    - `line_cap: u8` (`0 = Butt, 1 = Round, 2 = Square`), `line_join: u8` (`0 = Miter, 1 = Round, 2 = Bevel`), `dash_count: u8`
    - `fill_color: u32`, `stroke_color: u32`, `line_width: f32`, `arrow_size: f32`
    - `shadow_blur: f32`, `shadow_dx: f32`, `shadow_dy: f32`, `shadow_color: u32`
    - `point_count: u32`
    - `dash_count` × `f32`
    - `point_count` × (`x: f32`, `y: f32`) (SVG curves & `start`/`end` path trim flattened cleanly in JS/C)
12. **`tag = 12` (`PushClipRect`)** — 20 bytes after tag:
    - `x, y, w, h, radius: f32`
13. **`tag = 13` (`PopClip`)** — 0 bytes after tag.
14. **`tag = 14` (`PushBlur`)** — 4 bytes after tag:
    - `radius: f32` (Gaussian/3-pass box blur radius in px over children drawn before `PopBlur`)
15. **`tag = 15` (`PopBlur`)** — 0 bytes after tag.

---

## 3. C FFI Contracts

### 3A. Motion Canvas Bridge (`csrc/mc_bridge.h`)
Thread safety: distinct `uint64_t` handles own independent `JSRuntime` + `JSContext` + CoreText font tables and may run concurrently on different threads.

```c
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

uint64_t mc_new(void);
void mc_free(uint64_t handle);

// Register TTF/OTF bytes for accurate CoreText measurement inside QuickJS.
// family_id: 0=Sans, 1=Mono, 2=Math; weight: 400..800; italic: 0 or 1.
// Returns 0 on success, non-zero on error.
int32_t mc_register_font(
    uint64_t handle,
    uint8_t family_id, uint16_t weight, uint8_t italic,
    const uint8_t *ttf_ptr, size_t ttf_len
);

// Evaluate bundled Motion Canvas JS (output of js/mc/bundle.mjs).
int32_t mc_load_bundle(uint64_t handle, const uint8_t *code_ptr, size_t code_len);

// Write JSON metadata for compositions:
// [{"id":"my-video","width":1920,"height":1080,"fps":30,"durationInFrames":59939,"audio":"/abs/path/voice.mp3"},
//  {"id":"intro","width":1920,"height":1080,"fps":30,"durationInFrames":5420,"audio":""}, ...]
// Returns bytes written (>= 0), -1 on error, or -needed_bytes (<= -2).
int64_t mc_list_compositions(uint64_t handle, uint8_t *out_ptr, size_t out_len);

// The same JSON without playing any scene: durationInFrames is 0 where it is not known yet.
int64_t mc_describe(uint64_t handle, uint8_t *out_ptr, size_t out_len);

// Render `frame` of `comp_id` into `out_ptr[0..out_len]` as DLR1 binary DrawList.
// Sequential calls (frame == prev + 1) advance the scene generator in O(1);
// non-sequential seeks fast-step the target scene cleanly without emitting skipped frames.
// Returns bytes written (>= 0), -1 on error, or -needed_bytes (<= -2).
int64_t mc_render_frame(
    uint64_t handle,
    const uint8_t *comp_id_ptr, size_t comp_id_len,
    int32_t frame,
    uint8_t *out_ptr, size_t out_len
);

int64_t mc_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
```

### 3B. Video Encoder Additions (`csrc/video_enc.h`)
On top of the five functions in CONTRACT.md section 2B. `venc_open` refuses bitrates above `100_000_000` bps: extreme values can panic macOS inside the hardware encoder.

```c
// Attach an external audio file (MP3, WAV, M4A/AAC) to be decoded via Apple AudioToolbox
// (ExtAudioFile) and encoded to AAC-LC into a second MP4 audio track (`soun`/`mp4a`/`esds`)
// synchronized from `offset_sec` and trimmed to the video duration on `venc_close`.
// Must be called after `venc_open` and before `venc_close`. Returns 0 on success.
int32_t venc_attach_audio(
    uint64_t handle,
    const uint8_t *audio_path_ptr, size_t audio_path_len,
    double offset_sec
);

// Enable or disable VFR static-hold optimization (default 0 = strict CFR).
// When enabled (1), `venc_repeat_last(h, count)` extends the previous sample's `stts`
// duration instead of re-encoding every held frame through VideoToolbox (splitting holds
// longer than 60 frames / 2s so seeking remains responsive). Returns 0 on success.
int32_t venc_set_vfr_holds(uint64_t handle, int32_t enable);
```
