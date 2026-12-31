# hgb v0.2 Contract — Real-World Media, SVG, Custom Fonts & Quality

Extends `hgb` with `<Img>`, `<svg>`, `<Video>`/`<OffthreadVideo>`, multi-track `<Audio>`, custom local TTF fonts, bounded blur/glow memory, HEVC & constant-quality encoding—while keeping 100% backwards compatibility with v0.1 (`SIR1` v1, `DLR1` tags 1–15, all 58 existing tests, and 17/17 Remotion keyframes SSIM >= 0.9927).

---

## 1. Binary Protocol Extensions

### 1A. `DLR1` New Commands (Tags 16 & 17, Little-Endian)
Append to existing `DLR1` tags `1..15` (see `docs/MOTION_CANVAS_CONTRACT.md`).

- **`tag = 16` (`DrawImage`)** — `30 + path_len` bytes after tag:
  - `x: f32`, `y: f32`, `w: f32`, `h: f32`, `radius: f32` (destination box + rounded corners in px)
  - `object_fit: u8` (`0 = Fill`, `1 = Contain`, `2 = Cover`, `3 = None`)
  - `reserved: u8` (`0`)
  - `opacity: f32` (`0.0..=1.0`)
  - `path_len: u32`
  - `path_bytes: [u8; path_len]` (UTF-8 path to PNG/JPEG/WebP/BMP)

- **`tag = 17` (`DrawVideo`)** — `38 + path_len` bytes after tag:
  - `x: f32`, `y: f32`, `w: f32`, `h: f32`, `radius: f32`
  - `object_fit: u8` (`0 = Fill`, `1 = Contain`, `2 = Cover`)
  - `reserved: u8` (`0`)
  - `opacity: f32` (`0.0..=1.0`)
  - `time_sec: f64` (exact playback timestamp in seconds inside source MP4)
  - `path_len: u32`
  - `path_bytes: [u8; path_len]` (UTF-8 path to MP4 file)

### 1B. `SIR1` Backwards-Compatible Extensions (Remotion)
Keep the 20-byte header and 132-byte fixed node header **exact same byte size**!
- Offset `126` (previously `reserved: u16` low byte): `font_family_id: u8` (`0` = default Inter; `>= 1` = registered custom font family ID from `loadFont`).
- Offset `127` (previously `reserved: u16` high byte): `font_style: u8` (`0` = Normal, `1` = Italic).
- Existing `kind` values: `0 = Box`, `1 = Text` (unchanged).
- New `kind` values (optional payload immediately after transform section, same slot as Text):
  - **`kind = 2` (`Image`)**:
    - `object_fit: u8` (`0 = Fill`, `1 = Contain`, `2 = Cover`, `3 = None`)
    - `src_len: u32`, followed by `src_bytes: [u8; src_len]` (resolved UTF-8 file path).
  - **`kind = 3` (`Video`)**:
    - `object_fit: u8` (`0 = Fill`, `1 = Contain`, `2 = Cover`)
    - `muted: u8` (`0` or `1`)
    - `volume: f32`
    - `time_sec: f64`
    - `src_len: u32`, followed by `src_bytes: [u8; src_len]` (resolved UTF-8 MP4 path).
  - **`kind = 4` (`Svg`)**:
    - `view_x: f32`, `view_y: f32`, `view_w: f32`, `view_h: f32`
    - `dlr_bytes_len: u32`, followed by `dlr_bytes: [u8; dlr_bytes_len]` — a valid `DLR1` payload (tags `1, 2, 4, 5, 6, 8, 9, 10, 11, 12, 13`) expressed in the SVG's `(view_x..view_x+view_w, view_y..view_y+view_h)` coordinate space!
    - When laying out an `Svg` node, `pkg/scene_layout` computes its box `(x, y, w, h)` and emits a `PushLayer` scaling/translating `(view_x, view_y, view_w, view_h)` into `(x, y, w, h)` (or passes the embedded `DLR1` bytes via a `DrawCmd.SvgEmbed { x, y, w, h, view_x, view_y, view_w, view_h, dlr_bytes }` / decoded commands) cleanly!

---

Two rules for nodes of kind 2, 3 and 4, which have no children:
- **Natural size:** `col_gap` (offset 92) carries the natural width and `row_gap` (offset 88) the natural height in px, `0` = unknown. Layout derives auto sizes and the aspect ratio from them; they are not gaps. JS sets them for every `Svg`, and for images and videos unless both sides are given in px.
- **SVG viewport clip:** unless `overflow` is `visible`, the first command of the embedded list is a `PushClipRect` of the view box, closed by the last command. Layout widens it to the node's whole content box, with its corner radius: `xMidYMid meet` leaves bars beside the view box, and shapes may be drawn there. Layout also moves all commands to canvas pixels, so `SvgEmbed` has `view_* == (x, y, w, h)` and its commands are appended as they are. Any other `view_*` marks a list that layout could not read, and is an error.

---

## 2. C FFI Contracts

### 2A. Hardware Video Decoder (`csrc/video_dec.h`)
Pure C MP4 demuxer (`avc1`/`avcC` H.264 & `hvc1`/`hev1`/`hvcC` HEVC) + macOS `VTDecompressionSession` + `vImage` NV12→RGBA8888. Zero FFmpeg subprocesses! Thread-safe across distinct `uint64_t` handles.

```c
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Open an H.264 or HEVC MP4 file for hardware frame decoding.
// Returns opaque handle (> 0) on success, 0 on failure (reason: vdec_last_error(0, ...)).
uint64_t vdec_open(const uint8_t *path_ptr, size_t path_len);

// Free decoder, session, and cached frames. No-op if handle == 0.
void vdec_close(uint64_t handle);

// Query video stream metadata. Out pointers are non-null scalar pointers (Blood `mut u32`/`mut u64`).
// Returns 0 on success, non-zero on error.
int32_t vdec_info(
    uint64_t handle,
    uint32_t *out_width,
    uint32_t *out_height,
    uint64_t *out_duration_us,
    uint32_t *out_fps_num,
    uint32_t *out_fps_den
);

// Decode the frame visible at `time_sec` (clamped to [0, duration]) into tightly-packed
// RGBA8888 (`rgba_len` must equal width * height * 4).
// Fast paths: same frame -> cached memcpy; next sequential frame -> single delta decode.
// Returns 0 on success, non-zero on error.
int32_t vdec_frame_at(
    uint64_t handle,
    double time_sec,
    uint8_t *rgba_ptr, size_t rgba_len
);

// Copy last error message (UTF-8) for handle (or 0 for thread-local open errors).
int64_t vdec_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
```

### 2B. Video Encoder Extensions (`csrc/video_enc.h`)
Keep ALL 7 v0.1 functions 100% backwards-compatible (`venc_open`, `venc_write_rgba`, `venc_repeat_last`, `venc_attach_audio`, `venc_set_vfr_holds`, `venc_close`, `venc_last_error`) and enforce `bitrate_bps <= 100_000_000` strictly!

```c
// Extended open supporting codec selection and VideoToolbox constant-quality VBR.
// codec: 0 = H.264 (avc1/avcC), 1 = HEVC (hvc1/hvcC).
// quality: 0.0 uses bitrate mode (`bitrate_bps`, 0 = 8 Mbps default, <= 100 Mbps cap);
//          0.01..=1.0 enables VideoToolbox constant-quality VBR (e.g. 0.65).
// hgb itself never passes more than 0.90 (`MAX_QUALITY` in src/native.blood): this mode ignores data rate
// limits, and extreme rates can panic macOS inside the hardware encoder.
uint64_t venc_open_ex(
    const uint8_t *path_ptr, size_t path_len,
    uint32_t width, uint32_t height, uint32_t fps,
    uint32_t bitrate_bps, uint32_t codec, float quality
);

// Schedule an audio clip (MP3, WAV, M4A, or MP4 audio track) to be mixed into the
// output MP4's AAC-LC sound track. May be called multiple times before `venc_close`.
// - timeline_start_sec: where the clip begins in output video time (>= 0.0)
// - source_trim_start_sec: seek offset inside the source audio file (>= 0.0)
// - duration_sec: max seconds to play from this clip (<= 0.0 means play until EOF/video end)
// - volume: linear gain (1.0 = unity, 0.0 = silent, >1.0 amplified with soft limiter)
// Returns 0 on success, non-zero on error.
int32_t venc_add_audio_clip(
    uint64_t handle,
    const uint8_t *path_ptr, size_t path_len,
    double timeline_start_sec,
    double source_trim_start_sec,
    double duration_sec,
    float volume
);
```

### 2C. QuickJS / Motion Canvas Asset Discovery Additions
- **`csrc/qjs_bridge.h`** adds:
  - `int64_t qjs_list_fonts(uint64_t handle, uint8_t *out_ptr, size_t out_len)` — JSON array `[{"familyId":1,"family":"MyFont","weight":400,"italic":false,"path":"/abs/font.ttf"}, ...]`
  - `int64_t qjs_list_audio_clips(uint64_t handle, const uint8_t *comp_id_ptr, size_t comp_id_len, const uint8_t *props_json_ptr, size_t props_json_len, uint8_t *out_ptr, size_t out_len)` — JSON array `[{"path":"/abs/a.wav","timelineStartSec":0.0,"sourceTrimStartSec":0.0,"durationSec":5.0,"volume":1.0}, ...]`
- **`csrc/mc_bridge.h`** adds:
  - `int64_t mc_list_audio_clips(uint64_t handle, const uint8_t *comp_id_ptr, size_t comp_id_len, uint8_t *out_ptr, size_t out_len)` — JSON array of `<Video>` audio segments + project audio track!

---

## 3. Rasterizer Memory & Media Interface (`pkg/raster/`)

- `DrawCmd` gains:
  - `DrawImage { x: f32, y: f32, w: f32, h: f32, radius: f32, object_fit: u8, opacity: f32, path: str }`
  - `DrawVideo { x: f32, y: f32, w: f32, h: f32, radius: f32, object_fit: u8, opacity: f32, time_sec: f64, path: str }`
- `ImageCache` / `Rasterizer`:
  - `Rasterizer.register_image(mut r: Rasterizer, path: str, width: u32, height: u32, move rgba_premul: Vec<u8>)` (and `register_image_bytes(mut r, path, encoded_bytes: [u8]) fails { image.Error }` using Blood's `image.decode`!) so `pkg/raster` stays 100% pure Blood with zero Fs/FFI!
  - `Rasterizer.set_video_frame(mut r: Rasterizer, path: str, width: u32, height: u32, rgba_straight: [u8])` (overwrites reusable per-path buffer without reallocating when dimensions match!) so the root pipeline feeds decoded `vdec_frame_at` pixels cleanly into `Rasterizer` before calling `Rasterizer.render`!
- **Blur/Glow Memory Budget:** Clamp every blur & shadow scratch surface to the visible clipped canvas area + `3 * sigma` (capped tightly), reusing scratch storage across frames so heavy-glow 1080p scenes stay well under ~200 MB RSS instead of ~750 MB!

A path has one video frame at a time. `src/media.blood` therefore registers frames under the number of an open decoder instead of the path, so that one picture can show several moments of a file.
