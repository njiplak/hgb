// Hardware H.264 / HEVC (VideoToolbox) + AAC (AudioToolbox) encoder and streaming MP4 muxer.
// Pure C, no FFmpeg.
//
// Link: -framework VideoToolbox -framework CoreMedia -framework CoreVideo
//       -framework CoreFoundation -framework Accelerate -framework AudioToolbox
//
// Threading: distinct handles are fully independent and may be used concurrently.
// Calls on the SAME handle must be serialized by the caller.
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Open a hardware H.264 MP4 encoder writing to `path_ptr[0..path_len]` (UTF-8, truncates).
// width/height must be even (4:2:0). bitrate_bps == 0 selects 8 Mbps; more than 100 Mbps is
// rejected, because extreme bitrates can kernel-panic macOS inside the hardware encoder.
// Returns opaque handle (> 0) on success, 0 on failure (reason: venc_last_error(0, ...) on
// the same thread).
uint64_t venc_open(
    const uint8_t *path_ptr, size_t path_len,
    uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrate_bps
);

// venc_open with a choice of codec and rate control.
// codec: 0 = H.264 (avc1), 1 = HEVC Main 8-bit (hvc1).
// quality: 0 = bitrate mode, exactly like venc_open. 0.01..1 = constant quality: the size
// follows the content, and bitrate_bps, if not 0, is passed on as the average to aim for.
// The 100 Mbps limit on bitrate_bps applies in both modes.
// Constant quality alone has no upper bound on the size: VideoToolbox ignores its own data rate
// limits there. Values near 1 on large noisy frames can exceed 100 Mbps, so prefer 0.4..0.8.
uint64_t venc_open_ex(
    const uint8_t *path_ptr, size_t path_len,
    uint32_t width, uint32_t height, uint32_t fps,
    uint32_t bitrate_bps, uint32_t codec, float quality
);

// Submit one RGBA8888 frame (size must be width * height * 4, tightly packed, treated as
// opaque: alpha is ignored). `rgba_ptr` is not referenced after return.
// Returns 0 on success, non-zero on error.
int32_t venc_write_rgba(uint64_t handle, const uint8_t *rgba_ptr, size_t rgba_len);

// Fast path for static holds: repeat the most recently submitted frame `count` more times
// (real encoded frames at the configured fps, no re-upload/re-conversion; see also
// venc_set_vfr_holds).
// Returns 0 on success, non-zero on error.
int32_t venc_repeat_last(uint64_t handle, uint32_t count);

// Returned by venc_add_audio_clip and venc_attach_audio for a file without a readable audio
// track, such as a silent MP4. Callers mixing video sound can treat it as "nothing to add".
#define VENC_NO_AUDIO_TRACK 1

// Schedule a mono or stereo audio file (MP3, WAV, M4A, the sound of an MP4, ...: anything
// ExtAudioFile decodes) for the soundtrack. Any number of clips may be added, in any order and
// overlapping, until venc_close mixes them into one 192 kbps AAC-LC track of exactly the
// video's duration.
// - timeline_start_sec: where the clip begins in the video (>= 0)
// - source_trim_start_sec: how far into the file it starts (>= 0; silence if past its end)
// - duration_sec: longest time to play (<= 0: until the file or the video ends)
// - volume: linear gain, 0..1000 (1 = unchanged). Peaks above full scale are limited.
// The mix is 48 kHz if every clip is 48 kHz (or a multiple), else 44.1 kHz; it is stereo unless
// the only clip is mono.
// Returns 0 on success. On error the clip is not added and the encoder is still usable, but a
// source that becomes unreadable later makes venc_close fail.
int32_t venc_add_audio_clip(
    uint64_t handle,
    const uint8_t *path_ptr, size_t path_len,
    double timeline_start_sec,
    double source_trim_start_sec,
    double duration_sec,
    float volume
);

// Shorthand for one clip at unity volume that plays to the end. Call at most once.
// offset_sec > 0 starts that far into the file; offset_sec < 0 delays the audio by that much
// silence. Errors are those of venc_add_audio_clip.
int32_t venc_attach_audio(
    uint64_t handle,
    const uint8_t *audio_path_ptr, size_t audio_path_len,
    double offset_sec
);

// Variable-frame-rate holds, default 0 (strict constant frame rate). When non-zero,
// venc_repeat_last lengthens the previous sample instead of encoding every held frame,
// encoding a fresh one only every 60 frames so seeking stays fast. Total duration is
// identical either way. May be toggled at any time; affects later venc_repeat_last calls.
// Returns 0 on success.
int32_t venc_set_vfr_holds(uint64_t handle, int32_t enable);

// Flush VideoToolbox, finalize the MP4 moov atom, close the file, and ALWAYS free the handle.
// Returns 0 on success, non-zero on error (reason: venc_last_error(0, ...) on the same
// thread). On error the file is not a playable MP4. No-op returning 0 if handle == 0.
int32_t venc_close(uint64_t handle);

// Copy the last error message (UTF-8, not NUL-terminated, truncated to out_len) into out_ptr.
// Returns bytes written (0 = no error). handle == 0 reads the calling thread's last
// venc_open / venc_close failure.
int64_t venc_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
