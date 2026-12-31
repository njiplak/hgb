// QuickJS-NG bridge: runs a bundle built by js/bundle.mjs and serializes frames
// as Binary Scene IR ("SIR1"). See docs/CONTRACT.md sections 1 and 2A, and
// docs/V02_CONTRACT.md sections 1B and 2C. On macOS, link with ImageIO and
// CoreFoundation, which read the sizes of images.
//
// Each handle owns an independent runtime, so calls on distinct handles may run
// concurrently. A single handle may move between threads but must not be used by
// two at once.
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Create a new isolated QuickJS runtime + context. Returns 0 on failure.
uint64_t qjs_new(void);

// Destroy runtime + context. No-op if handle == 0.
void qjs_free(uint64_t handle);

// Evaluate bundled JS code (output of js/bundle.mjs), replacing any earlier one.
// Returns 0 on success, non-zero on JS exception (check qjs_last_error).
int32_t qjs_load_bundle(uint64_t handle, const uint8_t *code_ptr, size_t code_len);

// The functions below return the number of bytes written, -1 on error, or -needed_bytes
// (always <= -2) when out_len is too small, in which case nothing is written.

// Write JSON metadata for all registered compositions:
// [{"id":"HelloMotion","width":1920,"height":1080,"fps":30,"durationInFrames":150}, ...]
int64_t qjs_list_compositions(
    uint64_t handle,
    const uint8_t *props_json_ptr, size_t props_json_len,
    uint8_t *out_ptr, size_t out_len
);

// Render `frame` of `comp_id` as SIR1. Pass props_json_len == 0 for defaultProps.
int64_t qjs_render_frame(
    uint64_t handle,
    const uint8_t *comp_id_ptr, size_t comp_id_len,
    const uint8_t *props_json_ptr, size_t props_json_len,
    int32_t frame,
    uint8_t *out_ptr, size_t out_len
);

// List the faces that loadFont() registered, for the font_family_id of SIR1 nodes:
// [{"familyId":1,"family":"MyFont","weight":400,"italic":false,"path":"/abs/font.ttf"}, ...]
// Ids run from 1 to 255 in the order of registration, so every handle that runs the
// same bundle agrees on them. A family of only the default Inter files keeps id 0
// and is not listed. All faces are known once the bundle is loaded.
int64_t qjs_list_fonts(uint64_t handle, uint8_t *out_ptr, size_t out_len);

// List what sounds in `comp_id` (<Audio> and unmuted videos), by start time:
// [{"path":"/abs/a.wav","timelineStartSec":0,"sourceTrimStartSec":0,"durationSec":5,"volume":1}, ...]
// Evaluates every frame, unless the bundle has no such component. A volume that
// changes gives one clip per value. Loops give one clip per round. A clip whose
// source plays faster or slower also has "playbackRate"; its durationSec is still
// in seconds of the output video.
int64_t qjs_list_audio_clips(
    uint64_t handle,
    const uint8_t *comp_id_ptr, size_t comp_id_len,
    const uint8_t *props_json_ptr, size_t props_json_len,
    uint8_t *out_ptr, size_t out_len
);

// Copy the error of the most recent call on this handle (UTF-8, truncated to
// out_len, empty if that call succeeded). Returns bytes written.
int64_t qjs_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
