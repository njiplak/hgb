// QuickJS-NG bridge: runs a bundle built by js/bundle.mjs and serializes frames
// as Binary Scene IR ("SIR1"). See docs/CONTRACT.md sections 1 and 2A.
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

// The next two return the number of bytes written, -1 on error, or -needed_bytes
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

// Copy the error of the most recent call on this handle (UTF-8, truncated to
// out_len, empty if that call succeeded). Returns bytes written.
int64_t qjs_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
