# hgb architecture: scene IR, C bridges and draw list

The interfaces between the parts of `hgb`. Motion Canvas adds its own formats on top, described in
[MOTION_CANVAS_CONTRACT.md](MOTION_CANVAS_CONTRACT.md).

| Part | Paths | Role |
|---|---|---|
| CLI and pipeline | `main.blood`, `src/` | Arguments, threads, and the calls into everything below |
| JS bridge and Remotion shim | `csrc/qjs_bridge.*`, `js/`, `vendor/quickjs/` | Runs a bundle in QuickJS-NG and emits `SIR1` |
| Scene decoder and layout | `pkg/scene_layout/` | Decodes `SIR1`, lays out flexbox and text, emits draw commands |
| Rasterizer | `pkg/raster/` | Paints draw commands with SIMD; fonts, PNG and SSIM |
| Video encoder | `csrc/video_enc.*` | VideoToolbox H.264, AudioToolbox AAC and the MP4 muxer |

`pkg/scene_layout` and `pkg/raster` are packages of their own: `blood check` and `blood test` also run inside each.

---

## 1. Binary Scene IR (`SIR1`)

Little-endian binary encoding emitted by `csrc/qjs_bridge.c` and decoded by `pkg/scene_layout/`.

### Header (20 bytes)
| Offset | Type | Value / Meaning |
|---|---|---|
| `0..4` | `[u8; 4]` | Magic ASCII `"SIR1"` (`0x53, 0x49, 0x52, 0x31`) |
| `4..6` | `u16` | Format version = `1` |
| `6..8` | `u16` | Flags = `0` |
| `8..12` | `u32` | Canvas width in pixels (e.g. `1920`) |
| `12..16` | `u32` | Canvas height in pixels (e.g. `1080`) |
| `16..20` | `u32` | `node_count` (preorder DFS; parent always precedes children) |

### Node Record (repeated `node_count` times, little-endian)

#### Fixed Header (132 bytes)
| Offset | Type | Field | Notes |
|---|---|---|---|
| `0` | `u8` | `kind` | `0 = Box`, `1 = Text` |
| `1` | `u8` | `position` | `0 = Relative`, `1 = Absolute` |
| `2` | `u8` | `display` | `0 = Block`, `1 = Flex`, `2 = InlineBlock`, `3 = None` |
| `3` | `u8` | `flex_direction` | `0 = Row`, `1 = Column` |
| `4` | `u8` | `flex_wrap` | `0 = NoWrap`, `1 = Wrap` |
| `5` | `u8` | `justify_content` | `0 = FlexStart`, `1 = Center`, `2 = FlexEnd`, `3 = SpaceBetween` |
| `6` | `u8` | `align_items` | `0 = Stretch`, `1 = FlexStart`, `2 = Center`, `3 = FlexEnd` |
| `7` | `u8` | `box_sizing` | `0 = ContentBox`, `1 = BorderBox` |
| `8..12` | `i32` | `parent_idx` | `-1` for root node |
| `12` | `u8` | `width_unit` | `0 = Auto`, `1 = Px`, `2 = Percent` |
| `13` | `u8` | `height_unit` | `0 = Auto`, `1 = Px`, `2 = Percent` |
| `14` | `u8` | `flex_basis_unit` | `0 = Auto`, `1 = Px`, `2 = Percent` |
| `15` | `u8` | `extra_flags` | Bit `0`: has_shadow, Bit `1`: has_transform, Bits `4..7`: `grad_stop_count` (`0..=8`) |
| `16..20` | `f32` | `width_val` | `0.0` if Auto; percent in `0..100` (e.g. `50.0` for `"50%"`) |
| `20..24` | `f32` | `height_val` | `0.0` if Auto; percent in `0..100` |
| `24..28` | `f32` | `max_width` | `NaN` if unset |
| `28..32` | `f32` | `left` | `NaN` if auto |
| `32..36` | `f32` | `top` | `NaN` if auto |
| `36..40` | `f32` | `right` | `NaN` if auto |
| `40..44` | `f32` | `bottom` | `NaN` if auto |
| `44..48` | `f32` | `flex_grow` | default `0.0` |
| `48..52` | `f32` | `flex_shrink` | default `1.0` |
| `52..56` | `f32` | `flex_basis_val` | default `0.0` |
| `56..60` | `f32` | `pad_top` | px |
| `60..64` | `f32` | `pad_right` | px |
| `64..68` | `f32` | `pad_bottom` | px |
| `68..72` | `f32` | `pad_left` | px |
| `72..76` | `f32` | `margin_top` | px |
| `76..80` | `f32` | `margin_right` | px |
| `80..84` | `f32` | `margin_bottom` | px |
| `84..88` | `f32` | `margin_left` | px |
| `88..92` | `f32` | `row_gap` | px |
| `92..96` | `f32` | `col_gap` | px |
| `96..100` | `u32` | `bg_color` | Packed RGBA8888: `(R << 24) | (G << 16) | (B << 8) | A` (`0` = transparent) |
| `100..104` | `f32` | `border_width` | px (`0.0` = none) |
| `104..108` | `u32` | `border_color` | Packed RGBA8888 |
| `108..112` | `f32` | `border_radius` | px |
| `112..116` | `f32` | `opacity` | `0.0..=1.0`, default `1.0` |
| `116..120` | `u32` | `text_color` | Resolved/inherited RGBA8888 (root default `0x000000FF`) |
| `120..124` | `f32` | `font_size` | Resolved/inherited px (root default `16.0`) |
| `124..126` | `u16` | `font_weight` | Resolved/inherited (`400`, `600`, `800`; root default `400`) |
| `126..128` | `u16` | `reserved` | `0` |
| `128..132` | `f32` | `line_height` | Resolved/inherited unitless multiplier (e.g. `1.15`, `1.5`); negative = `normal` (what the JS side sends by default), resolved from the font as rounded ascent + rounded descent |

#### Optional Variable Sections (immediately following the 132-byte fixed header, in exact order)
1. **Linear Gradient** (present iff `grad_stop_count = (extra_flags >> 4) & 0x0F > 0`):
   - `angle_deg: f32` (CSS linear-gradient angle: `0` = to top, `90` = to right, `180` = to bottom)
   - `grad_stop_count` entries of `(pos: f32 [0.0..=1.0], color: u32 RGBA8888)` (8 bytes each).
2. **Box Shadow** (present iff `(extra_flags & 1) != 0`, 20 bytes):
   - `dx: f32`, `dy: f32`, `blur: f32`, `spread: f32`, `color: u32` (RGBA8888).
3. **2D Affine Transform** (present iff `(extra_flags & 2) != 0`, 24 bytes):
   - `m00: f32`, `m01: f32`, `m10: f32`, `m11: f32`, `tx: f32`, `ty: f32`.
   - Pre-multiplied in exact CSS transform-list order (`T_list = T_1 * T_2 * ... * T_k`), applied relative to the node's border-box center `(cx, cy)`:
     ```text
     dx = x - cx
     dy = y - cy
     x' = cx + m00 * dx + m01 * dy + tx
     y' = cy + m10 * dx + m11 * dy + ty
     ```
     - `translateX(a)` -> `(1, 0, 0, 1, a, 0)`
     - `translateY(b)` -> `(1, 0, 0, 1, 0, b)`
     - `scale(s)` -> `(s, 0, 0, s, 0, 0)`
     - `rotate(deg)` -> `(cos θ, -sin θ, sin θ, cos θ, 0, 0)` (clockwise in screen-down Y coordinates).
4. **Text Payload** (present iff `kind == 1`):
   - `text_len: u32`
   - `text_bytes: [u8; text_len]` (UTF-8, not NUL-terminated).

> **Determinism rule for static-frame caching:** Identical visual frames MUST serialize byte-for-byte identically (no pointer addresses, no non-deterministic map ordering, `-0.0` canonicalized to `+0.0`).

---

## 2. C FFI Contracts (Blood `extern service` compatible)

Blood passes slices `x: [u8]` as `(const uint8_t* ptr, size_t len)` and `mut x: [u8]` as `(uint8_t* ptr, size_t len)`. Every function below uses `(ptr, len)` pairs and opaque `uint64_t` handles (`0` = error/null).

### 2A. QuickJS Bridge (`csrc/qjs_bridge.h`)
Thread safety: Each `uint64_t` handle owns an independent `JSRuntime` + `JSContext`. Concurrent calls on **distinct** handles are thread-safe (compatible with Blood `shareable extern service` + `PoolTasks`).

```c
#pragma once
#include <stddef.h>
#include <stdint.h>

// Create a new isolated QuickJS runtime + context. Returns 0 on failure.
uint64_t qjs_new(void);

// Destroy runtime + context. No-op if handle == 0.
void qjs_free(uint64_t handle);

// Evaluate bundled JS code (e.g. output of js/bundle.mjs).
// Returns 0 on success, non-zero on JS exception (check qjs_last_error).
int32_t qjs_load_bundle(uint64_t handle, const uint8_t *code_ptr, size_t code_len);

// Write JSON metadata for registered compositions into out_buf:
// [{"id":"HelloMotion","width":1920,"height":1080,"fps":30,"durationInFrames":150}, ...]
// Returns bytes written (>= 0), or negative on error / buffer too small (-needed_bytes).
int64_t qjs_list_compositions(
    uint64_t handle,
    const uint8_t *props_json_ptr, size_t props_json_len,
    uint8_t *out_ptr, size_t out_len
);

// Render `frame` of `comp_id` with optional `props_json` (pass len=0 for defaultProps)
// directly into `out_ptr[0..out_len]` as Binary Scene IR ("SIR1").
// Returns bytes written (>= 0), or negative on error / buffer too small.
int64_t qjs_render_frame(
    uint64_t handle,
    const uint8_t *comp_id_ptr, size_t comp_id_len,
    const uint8_t *props_json_ptr, size_t props_json_len,
    int32_t frame,
    uint8_t *out_ptr, size_t out_len
);

// Copy last error message (UTF-8) for this handle into out_ptr. Returns bytes written.
int64_t qjs_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);
```

### 2B. Hardware Video Encoder (`csrc/video_enc.h`)
Pure C Apple VideoToolbox (`VTCompressionSession`) H.264 encoder + pure C MP4 (`ftyp`/`mdat`/`moov` with `avcC`) muxer. Zero FFmpeg subprocess dependency.

```c
#pragma once
#include <stddef.h>
#include <stdint.h>

// Open a hardware H.264 MP4 encoder writing to `path_ptr[0..path_len]`.
// bitrate_bps == 0 selects a sensible default (e.g. 8_000_000 for 1080p30).
// Returns opaque handle (> 0) on success, 0 on failure.
uint64_t venc_open(
    const uint8_t *path_ptr, size_t path_len,
    uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrate_bps
);

// Submit one RGBA8888 frame (size must be width * height * 4, tightly packed).
// Returns 0 on success, non-zero on error.
int32_t venc_write_rgba(uint64_t handle, const uint8_t *rgba_ptr, size_t rgba_len);

// Fast path for static holds: repeat the most recently submitted frame `count` more times
// (still encodes valid video frames at the configured fps without re-uploading/re-converting).
// Returns 0 on success, non-zero on error.
int32_t venc_repeat_last(uint64_t handle, uint32_t count);

// Flush VideoToolbox, finalize MP4 moov atom, close file, and free handle.
// Returns 0 on success, non-zero on error.
int32_t venc_close(uint64_t handle);

// Copy last error message (UTF-8) into out_ptr. Returns bytes written.
int64_t venc_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);
```

---

## 3. DrawList Interface (`pkg/scene_layout` -> `pkg/raster`)

`pkg/scene_layout` and `pkg/raster` give draw commands the same meaning, so `src/paint.blood` only converts between their types:

- **Coordinate space**: `(0, 0)` top-left, `+x` right, `+y` down, in pixels.
- **Colors**: packed `u32` RGBA8888 `(R << 24) | (G << 16) | (B << 8) | A`.
- **Fonts**: Inter TTF faces in `examples/public/fonts/`:
  - weight `< 500` -> `Inter_400Regular.ttf`
  - weight `500..=699` -> `Inter_600SemiBold.ttf`
  - weight `>= 700` -> `Inter_800ExtraBold.ttf`
- **Baseline convention** (matches Chrome): `ascent_px = round(font_ascender * font_size / units_per_em)` and `descent_px = round(-font_descender * font_size / units_per_em)`. `half_leading = floor((line_height_px - (ascent_px + descent_px)) / 2)`, and the text baseline is `y_baseline = line_y + half_leading + ascent_px`. `pkg/raster` snaps the baseline to whole device pixels when it paints.
- **Draw commands** (in painter's order):
  1. `PushLayer { opacity: f32, has_transform: bool, cx: f32, cy: f32, m00: f32, m01: f32, m10: f32, m11: f32, tx: f32, ty: f32 }`
  2. `PopLayer`
  3. `BoxShadow { x: f32, y: f32, w: f32, h: f32, radius: f32, dx: f32, dy: f32, blur: f32, spread: f32, color: u32 }`
  4. `FillRect { x: f32, y: f32, w: f32, h: f32, radius: f32, color: u32 }`
  5. `FillLinearGradient { x: f32, y: f32, w: f32, h: f32, radius: f32, angle_deg: f32, stops: Vec<GradStop> }` where `GradStop { pos: f32, color: u32 }`
  6. `StrokeRect { x: f32, y: f32, w: f32, h: f32, radius: f32, border_width: f32, color: u32 }`
  7. `TextRun { x: f32, y_baseline: f32, font_size: f32, font_weight: u16, color: u32, text: str }`
