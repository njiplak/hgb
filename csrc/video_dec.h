// Hardware H.264 / HEVC MP4 decoder (VideoToolbox) with a built-in demuxer.
// Pure C, no FFmpeg.
//
// Link: -framework VideoToolbox -framework CoreMedia -framework CoreVideo
//       -framework CoreFoundation -framework Accelerate
//
// Threading: distinct handles are fully independent and may be used concurrently.
// Calls on the SAME handle must be serialized by the caller.
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Open the first H.264 (avc1/avc3) or HEVC (hvc1/hev1) track of the MP4 at
// `path_ptr[0..path_len]` (UTF-8). Fragmented MP4 is not supported.
// Returns opaque handle (> 0) on success, 0 on failure (reason: vdec_last_error(0, ...) on the
// same thread).
uint64_t vdec_open(const uint8_t *path_ptr, size_t path_len);

// Free decoder, session, and cached frames. No-op if handle == 0.
void vdec_close(uint64_t handle);

// Stream metadata. Width and height are as displayed (after the track's 90/180/270 degree
// rotation, if any). The frame rate is the average for variable-frame-rate files.
// Returns 0 on success, non-zero on error.
int32_t vdec_info(
    uint64_t handle,
    uint32_t *out_width,
    uint32_t *out_height,
    uint64_t *out_duration_us,
    uint32_t *out_fps_num,
    uint32_t *out_fps_den
);

// Write the frame visible at `time_sec` (clamped to [0, duration]) as tightly packed, opaque
// RGBA8888; `rgba_len` must equal width * height * 4. A frame counts as visible from 0.5 ms
// before its timestamp, so that times computed as frame / fps never land one frame early.
// Repeating a frame is a memcpy. Moving forward decodes each sample once and reads a few
// samples ahead in the background; anything else restarts at the nearest usable keyframe.
// Returns 0 on success, non-zero on error (the handle stays usable).
int32_t vdec_frame_at(
    uint64_t handle,
    double time_sec,
    uint8_t *rgba_ptr, size_t rgba_len
);

// Copy the last error message (UTF-8, not NUL-terminated, truncated to out_len) into out_ptr.
// Returns bytes written (0 = no error). handle == 0 reads the calling thread's last vdec_open
// failure.
int64_t vdec_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
