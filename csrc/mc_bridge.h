#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

uint64_t mc_new(void);
void mc_free(uint64_t handle);

// Register TTF/OTF bytes for accurate CoreText measurement inside QuickJS.
// family_id: 0=Sans, 1=Mono, 2=Math, 3..255=custom; weight: 400..800; italic: 0 or 1.
// Custom fonts are picked by their own names: a `fontFamily` of "Name", or a list that has it
// before any of the built-in families.
// Returns 0 on success, non-zero on error.
int32_t mc_register_font(
    uint64_t handle,
    uint8_t family_id, uint16_t weight, uint8_t italic,
    const uint8_t *ttf_ptr, size_t ttf_len
);

// Evaluate bundled Motion Canvas JS (output of js/mc/bundle.mjs).
int32_t mc_load_bundle(uint64_t handle, const uint8_t *code_ptr, size_t code_len);

// Write JSON metadata for compositions:
// [{"id":"my-video","width":1920,"height":1080,"fps":30,"durationInFrames":1800,"audio":"/abs/path/voice.mp3"},
//  {"id":"intro","width":1920,"height":1080,"fps":30,"durationInFrames":5420,"audio":""}, ...]
// Returns bytes written (>= 0), -1 on error, or -needed_bytes (<= -2).
int64_t mc_list_compositions(uint64_t handle, uint8_t *out_ptr, size_t out_len);

// The same JSON without playing any scene, so at once: durationInFrames is 0 for compositions whose
// length is not known yet. It is known after their last frame was passed. Same return values.
int64_t mc_describe(uint64_t handle, uint8_t *out_ptr, size_t out_len);

// Write the sound of `comp_id` as JSON: the project's audio track (project only) and the parts of
// <Video> nodes that play unmuted. Times are in seconds from the first frame of `comp_id`.
// [{"path":"/abs/a.mp4","timelineStartSec":0,"sourceTrimStartSec":1.5,"durationSec":2,"volume":1}, ...]
// Plays the scenes whose clips are not known yet, without drawing. Same return values.
int64_t mc_list_audio_clips(
    uint64_t handle,
    const uint8_t *comp_id_ptr, size_t comp_id_len,
    uint8_t *out_ptr, size_t out_len
);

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
