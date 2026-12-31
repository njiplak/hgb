// Hardware H.264 encoder (VideoToolbox) + streaming MP4 muxer. See video_enc.h.
//
// Data flow: RGBA -> (vImage, BT.709 limited range) pooled NV12 CVPixelBuffer ->
// VTCompressionSession -> output callback appends AVCC samples to `mdat` -> venc_close
// writes `moov`. Only 4 bytes per frame (plus 4 per keyframe) stay in memory.
//
// Audio: ExtAudioFile (decode, resample) -> AudioConverter (AAC-LC) -> `mdat`, pulled in
// one-second chunks between the video chunks by whichever thread is appending video.

#include "video_enc.h"

#include <Accelerate/Accelerate.h>
#include <AudioToolbox/AudioToolbox.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreMedia/CoreMedia.h>
#include <CoreVideo/CoreVideo.h>
#include <VideoToolbox/VideoToolbox.h>
#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ERR_CAP 256
#define TICKS_PER_FRAME 512u          // media timescale = fps * 512
#define MAX_IN_FLIGHT 32              // bounds pixel-buffer memory
#define IO_BUFFER_BYTES (1u << 20)
#define DEFAULT_BITRATE_BPS 8000000u
// SAFETY: gigabit-class bitrates have kernel-panicked macOS 27.2 / Apple M5 inside the
// hardware encoder. Never raise this, and never hand VideoToolbox an unchecked bitrate.
#define MAX_BITRATE_BPS 100000000u
#define MAX_HOLD_FRAMES 60u           // longest single sample in VFR-hold mode
#define AAC_BITRATE_BPS 192000u
#define AAC_PACKET_FRAMES 1024u
#define AUDIO_BUFFER_FRAMES 4096u

typedef struct {
    uint32_t *v;
    size_t len, cap;
} U32Vec;

// Attached audio track. The source is treated as endless (leading silence, file, trailing
// silence), so the track length is decided only by how many packets are pulled.
typedef struct {
    ExtAudioFileRef file;
    AudioConverterRef aac;
    uint32_t rate, channels;
    uint64_t lead_silence;            // silent frames still to emit before the file
    bool eof;
    uint32_t priming;                 // encoder delay, skipped by the edit list
    uint64_t duration;                // audible frames covered so far (excludes priming)
    float *pcm;                       // AUDIO_BUFFER_FRAMES interleaved frames
    uint8_t *packet;
    uint32_t packet_cap;
    uint64_t bytes;
    U32Vec sizes;                     // per-packet byte size
    U32Vec chunk_at;                  // video samples written before each audio chunk
    U32Vec chunk_packets;             // packets in each audio chunk
} Audio;

typedef struct {
    uint32_t width, height, fps;
    VTCompressionSessionRef session;
    CVPixelBufferPoolRef pool;
    CVPixelBufferRef last;            // most recently submitted frame (retained)
    vImage_ARGBToYpCbCr to_ycc;
    uint32_t submitted;               // samples handed to VideoToolbox
    uint32_t frames;                  // timeline length in frames; also the next PTS
    bool vfr_holds;
    // Samples lasting more than one frame (VFR holds only): index and extra frames.
    U32Vec hold_sample, hold_extra;
    _Atomic uint32_t completed;       // frames whose output callback has finished
    atomic_bool failed;               // sticky: the output can no longer be valid

    pthread_mutex_t lock;             // guards `err`
    char err[ERR_CAP];

    // Owned by the (serialized) output callback until venc_close has drained the session.
    FILE *file;
    char *io_buffer;
    uint64_t mdat_start;              // file offset of the 8-byte `free` box preceding mdat
    uint64_t mdat_bytes;              // sample payload bytes written so far
    U32Vec sizes;                     // per-sample byte size
    U32Vec syncs;                     // 1-based keyframe sample numbers
    uint32_t next_frame;              // lowest frame index the next sample may have
    CMFormatDescriptionRef format;    // SPS/PPS source for avcC (retained)
    _Atomic(Audio *) audio;           // published once by venc_attach_audio
} Encoder;

static _Thread_local char tls_err[ERR_CAP];

// ---------------------------------------------------------------- errors

static void set_err(Encoder *e, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void fail(Encoder *e, const char *fmt, ...) __attribute__((format(printf, 2, 3)));

// Recoverable misuse: the stream is still intact.
static void set_err(Encoder *e, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    pthread_mutex_lock(&e->lock);
    if (!atomic_load(&e->failed)) vsnprintf(e->err, ERR_CAP, fmt, ap);
    pthread_mutex_unlock(&e->lock);
    va_end(ap);
}

// Fatal: the first failure wins and every later call reports it.
static void fail(Encoder *e, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    pthread_mutex_lock(&e->lock);
    if (!atomic_exchange(&e->failed, true)) vsnprintf(e->err, ERR_CAP, fmt, ap);
    pthread_mutex_unlock(&e->lock);
    va_end(ap);
}

static bool push(U32Vec *v, uint32_t x) {
    if (v->len == v->cap) {
        size_t cap = v->cap ? v->cap * 2 : 1024;
        uint32_t *p = realloc(v->v, cap * sizeof *p);
        if (!p) return false;
        v->v = p;
        v->cap = cap;
    }
    v->v[v->len++] = x;
    return true;
}

// ---------------------------------------------------------------- big-endian box buffer

typedef struct {
    uint8_t *p;
    size_t len, cap;
    bool oom;
} Buf;

static void put(Buf *b, const void *src, size_t n) {
    if (b->oom) return;
    if (b->len + n > b->cap) {
        size_t cap = b->cap ? b->cap : 4096;
        while (cap < b->len + n) cap *= 2;
        uint8_t *p = realloc(b->p, cap);
        if (!p) {
            b->oom = true;
            return;
        }
        b->p = p;
        b->cap = cap;
    }
    if (n) memcpy(b->p + b->len, src, n);
    b->len += n;
}

static void be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

static void put8(Buf *b, uint8_t v) { put(b, &v, 1); }
static void put16(Buf *b, uint16_t v) {
    uint8_t t[2] = {(uint8_t)(v >> 8), (uint8_t)v};
    put(b, t, 2);
}
static void put32(Buf *b, uint32_t v) {
    uint8_t t[4];
    be32(t, v);
    put(b, t, 4);
}
static void put64(Buf *b, uint64_t v) {
    put32(b, (uint32_t)(v >> 32));
    put32(b, (uint32_t)v);
}
static void put_zeros(Buf *b, size_t n) {
    while (n--) put8(b, 0);
}
static void put_tag(Buf *b, const char *tag) { put(b, tag, 4); }

static size_t box(Buf *b, const char *tag) {
    size_t at = b->len;
    put32(b, 0);
    put_tag(b, tag);
    return at;
}
static size_t full_box(Buf *b, const char *tag, uint8_t version, uint32_t flags) {
    size_t at = box(b, tag);
    put32(b, (uint32_t)version << 24 | flags);
    return at;
}
static void end_box(Buf *b, size_t at) {
    if (!b->oom) be32(b->p + at, (uint32_t)(b->len - at));
}

// ---------------------------------------------------------------- moov

static void put_matrix(Buf *b) {
    static const uint32_t m[9] = {0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000};
    for (int i = 0; i < 9; i++) put32(b, m[i]);
}

// creation + modification time (0 keeps output deterministic); 64-bit in version 1 boxes.
static void put_time(Buf *b, bool wide) {
    put_zeros(b, wide ? 16 : 8);
}
static void put_duration(Buf *b, bool wide, uint64_t d) {
    if (wide) put64(b, d);
    else put32(b, (uint32_t)d);
}

// Builds avcC from the encoder's parameter sets. Returns false if they are unusable.
static bool put_avcc(Buf *b, CMFormatDescriptionRef fmt) {
    size_t count = 0;
    int nal_len = 0;
    const uint8_t *sps = NULL;
    size_t sps_len = 0;
    if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, &sps, &sps_len, &count,
                                                           &nal_len) != noErr ||
        sps_len < 4 || count < 2)
        return false;

    size_t at = box(b, "avcC");
    put8(b, 1);
    put(b, sps + 1, 3);  // profile, constraint flags, level
    put8(b, (uint8_t)(0xFC | (nal_len - 1)));
    // Parameter sets come SPS-first; count each kind by NAL type.
    for (int type = 7; type <= 8; type++) {
        size_t n_at = b->len;
        uint8_t n = 0;
        put8(b, 0);
        for (size_t i = 0; i < count; i++) {
            const uint8_t *ps = NULL;
            size_t len = 0;
            if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &ps, &len, NULL,
                                                                   NULL) != noErr ||
                len == 0 || len > UINT16_MAX)
                return false;
            if ((ps[0] & 0x1F) != type) continue;
            put16(b, (uint16_t)len);
            put(b, ps, len);
            n++;
        }
        if (n == 0 || n > 31) return false;
        if (!b->oom) b->p[n_at] = type == 7 ? (uint8_t)(0xE0 | n) : n;
    }
    if (sps[1] >= 100) {  // High-profile extension: 4:2:0, 8-bit luma/chroma, no SPS-Ext
        put8(b, 0xFC | 1);
        put8(b, 0xF8);
        put8(b, 0xF8);
        put8(b, 0);
    }
    end_box(b, at);
    return true;
}

// Run-length writer for stts: consecutive samples of equal duration share one entry.
typedef struct {
    size_t box, count_at;
    uint32_t entries, run, delta;
} Stts;

static Stts begin_stts(Buf *b) {
    Stts t = {.box = full_box(b, "stts", 0, 0), .count_at = b->len};
    put32(b, 0);
    return t;
}
static void flush_stts(Buf *b, Stts *t) {
    if (!t->run) return;
    put32(b, t->run);
    put32(b, t->delta);
    t->entries++;
    t->run = 0;
}
static void add_stts(Buf *b, Stts *t, uint32_t delta) {
    if (delta != t->delta) flush_stts(b, t);
    t->delta = delta;
    t->run++;
}
static void end_stts(Buf *b, Stts *t) {
    flush_stts(b, t);
    if (!b->oom) be32(b->p + t->count_at, t->entries);
    end_box(b, t->box);
}

// Duration in frames of sample i; `cursor` walks the sparse hold list alongside i.
static uint32_t sample_frames(const Encoder *e, uint32_t i, size_t *cursor) {
    if (*cursor < e->hold_sample.len && e->hold_sample.v[*cursor] == i)
        return 1 + e->hold_extra.v[(*cursor)++];
    return 1;
}

typedef struct {
    uint64_t *offset;
    uint32_t *samples;
    uint32_t len;
} Chunks;

static bool alloc_chunks(Chunks *c, size_t cap) {
    c->offset = malloc((cap + 1) * sizeof *c->offset);
    c->samples = malloc((cap + 1) * sizeof *c->samples);
    return c->offset && c->samples;
}
static void free_chunks(Chunks *c) {
    free(c->offset);
    free(c->samples);
}

// Recomputes where every chunk was written. A video chunk covers one second of the timeline
// and is contiguous; audio chunks sit between video chunks.
static bool layout_chunks(const Encoder *e, const Audio *a, Chunks *video, Chunks *audio) {
    const uint32_t n = (uint32_t)e->sizes.len;
    const uint32_t audio_chunks = a ? (uint32_t)a->chunk_at.len : 0;
    if (!alloc_chunks(video, n) || !alloc_chunks(audio, audio_chunks)) return false;

    uint64_t off = e->mdat_start + 16, frame = 0, second = 0;
    size_t hold = 0, packet = 0;
    for (uint32_t i = 0; i <= n; i++) {
        bool split = i == 0;
        while (audio->len < audio_chunks && a->chunk_at.v[audio->len] == i) {
            const uint32_t packets = a->chunk_packets.v[audio->len];
            audio->offset[audio->len] = off;
            audio->samples[audio->len++] = packets;
            for (uint32_t k = 0; k < packets; k++) off += a->sizes.v[packet++];
            split = true;
        }
        if (i == n) break;
        if (split || frame / e->fps != second) {
            video->offset[video->len] = off;
            video->samples[video->len++] = 0;
            second = frame / e->fps;
        }
        video->samples[video->len - 1]++;
        off += e->sizes.v[i];
        frame += sample_frames(e, i, &hold);
    }
    return true;
}

// stsc, stsz and stco/co64: where each sample lives.
static void put_sample_locations(Buf *b, const Chunks *c, const U32Vec *sizes, bool wide) {
    size_t stsc = full_box(b, "stsc", 0, 0);
    const size_t count_at = b->len;
    uint32_t entries = 0;
    put32(b, 0);
    for (uint32_t i = 0; i < c->len; i++) {
        if (i && c->samples[i] == c->samples[i - 1]) continue;
        put32(b, i + 1);
        put32(b, c->samples[i]);
        put32(b, 1);
        entries++;
    }
    if (!b->oom) be32(b->p + count_at, entries);
    end_box(b, stsc);

    size_t stsz = full_box(b, "stsz", 0, 0);
    put32(b, 0);
    put32(b, (uint32_t)sizes->len);
    for (size_t i = 0; i < sizes->len; i++) put32(b, sizes->v[i]);
    end_box(b, stsz);

    size_t stco = full_box(b, wide ? "co64" : "stco", 0, 0);
    put32(b, c->len);
    for (uint32_t i = 0; i < c->len; i++) {
        if (wide) put64(b, c->offset[i]);
        else put32(b, (uint32_t)c->offset[i]);
    }
    end_box(b, stco);
}

static void put_video_stbl(Buf *b, const Encoder *e, const Chunks *chunks, bool wide,
                           bool *avcc_ok) {
    const size_t stbl = box(b, "stbl");
    size_t stsd = full_box(b, "stsd", 0, 0);
    put32(b, 1);
    size_t avc1 = box(b, "avc1");
    put_zeros(b, 6);
    put16(b, 1);  // data reference index
    put_zeros(b, 16);
    put16(b, (uint16_t)e->width);
    put16(b, (uint16_t)e->height);
    put32(b, 0x00480000);  // 72 dpi
    put32(b, 0x00480000);
    put32(b, 0);
    put16(b, 1);  // frames per sample
    put_zeros(b, 32);  // compressor name
    put16(b, 24);
    put16(b, 0xFFFF);
    *avcc_ok = put_avcc(b, e->format);
    size_t colr = box(b, "colr");
    put_tag(b, "nclx");
    put16(b, 1);  // BT.709 primaries / transfer / matrix
    put16(b, 1);
    put16(b, 1);
    put8(b, 0);  // limited range
    end_box(b, colr);
    size_t pasp = box(b, "pasp");
    put32(b, 1);
    put32(b, 1);
    end_box(b, pasp);
    end_box(b, avc1);
    end_box(b, stsd);

    Stts stts = begin_stts(b);
    size_t hold = 0;
    for (uint32_t i = 0; i < e->sizes.len; i++)
        add_stts(b, &stts, sample_frames(e, i, &hold) * TICKS_PER_FRAME);
    end_stts(b, &stts);

    size_t stss = full_box(b, "stss", 0, 0);
    put32(b, (uint32_t)e->syncs.len);
    for (size_t i = 0; i < e->syncs.len; i++) put32(b, e->syncs.v[i]);
    end_box(b, stss);

    put_sample_locations(b, chunks, &e->sizes, wide);
    end_box(b, stbl);
}

// MPEG-4 descriptor header (ISO 14496-1) with a one-byte length.
static void put_descriptor(Buf *b, uint8_t tag, uint8_t len) {
    put8(b, tag);
    put8(b, len);
}

static void put_esds(Buf *b, const Audio *a) {
    uint32_t largest = 0;
    for (size_t i = 0; i < a->sizes.len; i++)
        if (a->sizes.v[i] > largest) largest = a->sizes.v[i];
    const uint64_t bits_x_rate = a->bytes * 8 * a->rate;

    size_t esds = full_box(b, "esds", 0, 0);
    put_descriptor(b, 0x03, 25);  // ES_Descriptor
    put16(b, 0);                  // ES id: 0 in MP4 files
    put8(b, 0);
    put_descriptor(b, 0x04, 17);  // DecoderConfigDescriptor
    put8(b, 0x40);                // MPEG-4 audio
    put8(b, 0x15);                // audio stream
    put8(b, (uint8_t)(largest >> 16));  // decoder buffer size
    put16(b, (uint16_t)largest);
    put32(b, (uint32_t)((uint64_t)largest * 8 * a->rate / AAC_PACKET_FRAMES));  // peak
    put32(b, (uint32_t)(bits_x_rate / (a->sizes.len * (uint64_t)AAC_PACKET_FRAMES)));
    put_descriptor(b, 0x05, 2);   // AudioSpecificConfig (ISO 14496-3): AAC-LC, 1024 frames
    put16(b, (uint16_t)(2u << 11 | (a->rate == 48000 ? 3u : 4u) << 7 | a->channels << 3));
    put_descriptor(b, 0x06, 1);   // SLConfigDescriptor: MP4 file
    put8(b, 2);
    end_box(b, esds);
}

static void put_audio_stbl(Buf *b, const Audio *a, const Chunks *chunks, bool wide) {
    const size_t stbl = box(b, "stbl");
    size_t stsd = full_box(b, "stsd", 0, 0);
    put32(b, 1);
    size_t mp4a = box(b, "mp4a");
    put_zeros(b, 6);
    put16(b, 1);  // data reference index
    put_zeros(b, 8);
    put16(b, (uint16_t)a->channels);
    put16(b, 16);  // bits per sample
    put32(b, 0);
    put32(b, a->rate << 16);
    put_esds(b, a);
    end_box(b, mp4a);
    end_box(b, stsd);

    // The last packet is shortened so the track ends exactly with the video.
    const uint64_t packets = a->sizes.len;
    Stts stts = begin_stts(b);
    for (uint64_t i = 0; i + 1 < packets; i++) add_stts(b, &stts, AAC_PACKET_FRAMES);
    add_stts(b, &stts,
             (uint32_t)(a->priming + a->duration - (packets - 1) * AAC_PACKET_FRAMES));
    end_stts(b, &stts);

    put_sample_locations(b, chunks, &a->sizes, wide);
    end_box(b, stbl);
}

static void put_tkhd(Buf *b, uint32_t id, uint64_t dur, uint16_t volume, uint32_t width,
                     uint32_t height) {
    const bool wide = dur > UINT32_MAX;
    size_t tkhd = full_box(b, "tkhd", wide, 3);  // enabled | in movie
    put_time(b, wide);
    put32(b, id);
    put32(b, 0);
    put_duration(b, wide, dur);
    put_zeros(b, 8);
    put_zeros(b, 4);  // layer, alternate group
    put16(b, volume);
    put16(b, 0);
    put_matrix(b);
    put32(b, width << 16);
    put32(b, height << 16);
    end_box(b, tkhd);
}

// mdhd + hdlr. `name_len` includes the terminating NUL.
static void put_media_header(Buf *b, uint32_t timescale, uint64_t dur, const char *type,
                             const char *name, size_t name_len) {
    const bool wide = dur > UINT32_MAX;
    size_t mdhd = full_box(b, "mdhd", wide, 0);
    put_time(b, wide);
    put32(b, timescale);
    put_duration(b, wide, dur);
    put16(b, 0x55C4);  // language "und"
    put16(b, 0);
    end_box(b, mdhd);
    size_t hdlr = full_box(b, "hdlr", 0, 0);
    put32(b, 0);
    put_tag(b, type);
    put_zeros(b, 12);
    put(b, name, name_len);
    end_box(b, hdlr);
}

static void put_dinf(Buf *b) {
    size_t dinf = box(b, "dinf");
    size_t dref = full_box(b, "dref", 0, 0);
    put32(b, 1);
    size_t url = full_box(b, "url ", 0, 1);  // media is in this file
    end_box(b, url);
    end_box(b, dref);
    end_box(b, dinf);
}

static void put_video_trak(Buf *b, const Encoder *e, uint64_t dur, const Chunks *chunks,
                           bool wide_offsets, bool *avcc_ok) {
    size_t trak = box(b, "trak");
    put_tkhd(b, 1, dur, 0, e->width, e->height);
    size_t mdia = box(b, "mdia");
    put_media_header(b, e->fps * TICKS_PER_FRAME, dur, "vide", "VideoHandler", 13);
    size_t minf = box(b, "minf");
    size_t vmhd = full_box(b, "vmhd", 0, 1);
    put_zeros(b, 8);
    end_box(b, vmhd);
    put_dinf(b);
    put_video_stbl(b, e, chunks, wide_offsets, avcc_ok);
    end_box(b, minf);
    end_box(b, mdia);
    end_box(b, trak);
}

static void put_audio_trak(Buf *b, const Audio *a, uint64_t movie_dur, const Chunks *chunks,
                           bool wide_offsets) {
    size_t trak = box(b, "trak");
    put_tkhd(b, 2, movie_dur, 0x0100, 0, 0);
    // Present the movie's exact duration, starting after the encoder delay.
    const bool wide = movie_dur > UINT32_MAX;
    size_t edts = box(b, "edts");
    size_t elst = full_box(b, "elst", wide, 0);
    put32(b, 1);
    put_duration(b, wide, movie_dur);
    put_duration(b, wide, a->priming);
    put32(b, 0x00010000);  // rate 1.0
    end_box(b, elst);
    end_box(b, edts);
    size_t mdia = box(b, "mdia");
    put_media_header(b, a->rate, a->priming + a->duration, "soun", "SoundHandler", 13);
    size_t minf = box(b, "minf");
    size_t smhd = full_box(b, "smhd", 0, 0);
    put32(b, 0);
    end_box(b, smhd);
    put_dinf(b);
    put_audio_stbl(b, a, chunks, wide_offsets);
    end_box(b, minf);
    end_box(b, mdia);
    end_box(b, trak);
}

static void put_moov(Buf *b, const Encoder *e, bool *avcc_ok) {
    const Audio *a = atomic_load(&e->audio);
    uint64_t dur = e->sizes.len;
    for (size_t i = 0; i < e->hold_extra.len; i++) dur += e->hold_extra.v[i];
    dur *= TICKS_PER_FRAME;
    const bool wide = dur > UINT32_MAX;
    const bool wide_offsets = e->mdat_start + 16 + e->mdat_bytes > UINT32_MAX;
    Chunks video = {0}, audio = {0};
    if (!layout_chunks(e, a, &video, &audio)) {
        b->oom = true;
        goto done;
    }

    const size_t moov = box(b, "moov");
    size_t mvhd = full_box(b, "mvhd", wide, 0);
    put_time(b, wide);
    put32(b, e->fps * TICKS_PER_FRAME);
    put_duration(b, wide, dur);
    put32(b, 0x00010000);  // rate 1.0
    put16(b, 0x0100);      // volume 1.0
    put_zeros(b, 10);
    put_matrix(b);
    put_zeros(b, 24);
    put32(b, a ? 3 : 2);  // next track id
    end_box(b, mvhd);
    put_video_trak(b, e, dur, &video, wide_offsets, avcc_ok);
    if (a) put_audio_trak(b, a, dur, &audio, wide_offsets);
    end_box(b, moov);
done:
    free_chunks(&video);
    free_chunks(&audio);
}

// ---------------------------------------------------------------- file

static bool write_all(Encoder *e, const void *p, size_t n) {
    if (fwrite(p, 1, n, e->file) == n) return true;
    fail(e, "write failed: %s", strerror(errno));
    return false;
}

// ftyp, then an 8-byte `free` box directly before the mdat header. If the payload outgrows
// 32 bits, those 16 bytes are overwritten with one 64-bit mdat header.
static bool write_file_head(Encoder *e) {
    Buf b = {0};
    size_t ftyp = box(&b, "ftyp");
    put_tag(&b, "isom");
    put32(&b, 512);
    put_tag(&b, "isom");
    put_tag(&b, "iso2");
    put_tag(&b, "avc1");
    put_tag(&b, "mp41");
    end_box(&b, ftyp);
    e->mdat_start = b.len;
    put32(&b, 8);
    put_tag(&b, "free");
    put32(&b, 8);
    put_tag(&b, "mdat");
    bool ok = !b.oom && write_all(e, b.p, b.len);
    if (b.oom) fail(e, "out of memory");
    free(b.p);
    return ok;
}

static void write_file_tail(Encoder *e) {
    Buf b = {0};
    bool avcc_ok = false;
    put_moov(&b, e, &avcc_ok);
    if (b.oom) fail(e, "out of memory building moov");
    else if (!avcc_ok) fail(e, "encoder produced unusable SPS/PPS");
    else write_all(e, b.p, b.len);
    free(b.p);
    if (atomic_load(&e->failed)) return;

    Buf h = {0};
    if (e->mdat_bytes + 8 > UINT32_MAX) {
        put32(&h, 1);
        put_tag(&h, "mdat");
        put64(&h, e->mdat_bytes + 16);
    } else {
        put32(&h, 8);
        put_tag(&h, "free");
        put32(&h, (uint32_t)(e->mdat_bytes + 8));
        put_tag(&h, "mdat");
    }
    if (h.oom) fail(e, "out of memory");
    else if (fseeko(e->file, (off_t)e->mdat_start, SEEK_SET) != 0)
        fail(e, "seek failed: %s", strerror(errno));
    else write_all(e, h.p, h.len);
    free(h.p);
}

// ---------------------------------------------------------------- audio

static void free_audio(Audio *a) {
    if (!a) return;
    if (a->aac) AudioConverterDispose(a->aac);
    if (a->file) ExtAudioFileDispose(a->file);
    free(a->pcm);
    free(a->packet);
    free(a->sizes.v);
    free(a->chunk_at.v);
    free(a->chunk_packets.v);
    free(a);
}

// AudioConverter input: leading silence, then the file, then silence forever.
static OSStatus audio_input(AudioConverterRef conv, UInt32 *io_frames, AudioBufferList *out,
                            AudioStreamPacketDescription **desc, void *ctx) {
    (void)conv;
    (void)desc;
    Audio *a = ctx;
    UInt32 n = *io_frames < AUDIO_BUFFER_FRAMES ? *io_frames : AUDIO_BUFFER_FRAMES;
    const UInt32 frame_bytes = a->channels * (UInt32)sizeof(float);
    bool silent = true;
    if (a->lead_silence) {
        if (n > a->lead_silence) n = (UInt32)a->lead_silence;
        a->lead_silence -= n;
    } else if (!a->eof) {
        UInt32 got = n;
        AudioBufferList list = {1, {{a->channels, n * frame_bytes, a->pcm}}};
        OSStatus st = ExtAudioFileRead(a->file, &got, &list);
        if (st != noErr) {
            *io_frames = 0;
            return st;
        }
        if (got) {
            n = got;
            silent = false;
        } else {
            a->eof = true;
        }
    }
    if (silent) memset(a->pcm, 0, (size_t)n * frame_bytes);
    out->mNumberBuffers = 1;
    out->mBuffers[0] = (AudioBuffer){a->channels, n * frame_bytes, a->pcm};
    *io_frames = n;
    return noErr;
}

// Appends one audio chunk that extends the track to the end of the first `video_frames`
// frames. Runs wherever video samples are appended, so it shares their serialization.
static void pump_audio(Encoder *e, Audio *a, uint32_t video_frames) {
    a->duration = ((uint64_t)video_frames * a->rate + e->fps - 1) / e->fps;
    const uint64_t end = a->priming + a->duration;
    uint32_t packets = 0;
    while ((uint64_t)a->sizes.len * AAC_PACKET_FRAMES < end) {
        UInt32 count = 1;
        AudioStreamPacketDescription desc = {0};
        AudioBufferList list = {1, {{a->channels, a->packet_cap, a->packet}}};
        OSStatus st = AudioConverterFillComplexBuffer(a->aac, audio_input, a, &count, &list,
                                                      &desc);
        if (st != noErr || count != 1 || desc.mDataByteSize == 0) {
            fail(e, "audio encode failed (%d)", (int)st);
            return;
        }
        if (!write_all(e, a->packet + desc.mStartOffset, desc.mDataByteSize)) return;
        if (!push(&a->sizes, desc.mDataByteSize)) {
            fail(e, "out of memory");
            return;
        }
        a->bytes += desc.mDataByteSize;
        e->mdat_bytes += desc.mDataByteSize;
        packets++;
    }
    if (packets && (!push(&a->chunk_at, (uint32_t)e->sizes.len) ||
                    !push(&a->chunk_packets, packets)))
        fail(e, "out of memory");
}

static bool open_audio_source(Encoder *e, Audio *a, const uint8_t *path, size_t path_len,
                              double offset_sec) {
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, path, (CFIndex)path_len, false);
    if (!url) {
        set_err(e, "invalid audio path");
        return false;
    }
    OSStatus st = ExtAudioFileOpenURL(url, &a->file);
    CFRelease(url);
    if (st != noErr) {
        set_err(e, "cannot open audio file (%d)", (int)st);
        return false;
    }
    AudioStreamBasicDescription src = {0};
    UInt32 size = sizeof src;
    st = ExtAudioFileGetProperty(a->file, kExtAudioFileProperty_FileDataFormat, &size, &src);
    if (st != noErr || !(src.mSampleRate > 0)) {
        set_err(e, "cannot read audio format (%d)", (int)st);
        return false;
    }
    if (src.mChannelsPerFrame < 1 || src.mChannelsPerFrame > 2) {
        set_err(e, "audio has %u channels: only mono and stereo are supported",
                (unsigned)src.mChannelsPerFrame);
        return false;
    }
    a->channels = src.mChannelsPerFrame;
    // Keep the two universally playable rates; resample anything else to the nearest family.
    a->rate = fmod(src.mSampleRate, 48000) == 0 ? 48000 : 44100;

    const UInt32 frame_bytes = a->channels * (UInt32)sizeof(float);
    const AudioStreamBasicDescription pcm = {
        .mSampleRate = a->rate,
        .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kAudioFormatFlagsNativeFloatPacked,
        .mBytesPerPacket = frame_bytes,
        .mFramesPerPacket = 1,
        .mBytesPerFrame = frame_bytes,
        .mChannelsPerFrame = a->channels,
        .mBitsPerChannel = 32,
    };
    const AudioStreamBasicDescription aac = {
        .mSampleRate = a->rate,
        .mFormatID = kAudioFormatMPEG4AAC,
        .mFramesPerPacket = AAC_PACKET_FRAMES,
        .mChannelsPerFrame = a->channels,
    };
    st = ExtAudioFileSetProperty(a->file, kExtAudioFileProperty_ClientDataFormat, sizeof pcm,
                                 &pcm);
    if (st != noErr) {
        set_err(e, "cannot decode audio file (%d)", (int)st);
        return false;
    }

    if (offset_sec < 0) {
        a->lead_silence = (uint64_t)llround(-offset_sec * a->rate);
    } else if (offset_sec > 0) {
        SInt64 frames = 0;
        size = sizeof frames;
        st = ExtAudioFileGetProperty(a->file, kExtAudioFileProperty_FileLengthFrames, &size,
                                     &frames);
        const SInt64 at = llround(offset_sec * src.mSampleRate);  // in file-rate frames
        if (st == noErr && at >= frames) a->eof = true;
        else if (st == noErr) st = ExtAudioFileSeek(a->file, at);
        if (st != noErr) {
            set_err(e, "cannot seek audio file (%d)", (int)st);
            return false;
        }
    }

    const UInt32 bitrate = AAC_BITRATE_BPS;
    AudioConverterPrimeInfo prime = {0};
    UInt32 prime_size = sizeof prime, cap_size = sizeof a->packet_cap;
    if ((st = AudioConverterNew(&pcm, &aac, &a->aac)) ||
        (st = AudioConverterSetProperty(a->aac, kAudioConverterEncodeBitRate, sizeof bitrate,
                                        &bitrate)) ||
        (st = AudioConverterGetProperty(a->aac, kAudioConverterPrimeInfo, &prime_size,
                                        &prime)) ||
        (st = AudioConverterGetProperty(a->aac,
                                        kAudioConverterPropertyMaximumOutputPacketSize,
                                        &cap_size, &a->packet_cap))) {
        set_err(e, "cannot create AAC encoder (%d)", (int)st);
        return false;
    }
    a->priming = prime.leadingFrames;
    a->pcm = malloc((size_t)AUDIO_BUFFER_FRAMES * frame_bytes);
    a->packet = malloc(a->packet_cap);
    if (!a->pcm || !a->packet) {
        set_err(e, "out of memory");
        return false;
    }
    return true;
}

int32_t venc_attach_audio(uint64_t handle, const uint8_t *audio_path_ptr, size_t audio_path_len,
                          double offset_sec) {
    Encoder *e = (Encoder *)(uintptr_t)handle;
    if (!e || atomic_load(&e->failed)) return -1;
    if (!audio_path_ptr || audio_path_len == 0 || memchr(audio_path_ptr, 0, audio_path_len)) {
        set_err(e, "invalid audio path");
        return -1;
    }
    if (!(fabs(offset_sec) <= 1e9)) {  // also rejects NaN
        set_err(e, "invalid audio offset");
        return -1;
    }
    if (atomic_load(&e->audio)) {
        set_err(e, "audio is already attached");
        return -1;
    }
    Audio *a = calloc(1, sizeof *a);
    if (!a) {
        set_err(e, "out of memory");
        return -1;
    }
    if (!open_audio_source(e, a, audio_path_ptr, audio_path_len, offset_sec)) {
        free_audio(a);
        return -1;
    }
    atomic_store(&e->audio, a);  // the output callback may start pulling from here on
    return 0;
}

// ---------------------------------------------------------------- VideoToolbox output

static bool same_parameter_sets(CMFormatDescriptionRef a, CMFormatDescriptionRef b) {
    size_t na = 0, nb = 0;
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex(a, 0, NULL, NULL, &na, NULL);
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex(b, 0, NULL, NULL, &nb, NULL);
    if (na != nb) return false;
    for (size_t i = 0; i < na; i++) {
        const uint8_t *pa = NULL, *pb = NULL;
        size_t la = 0, lb = 0;
        if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(a, i, &pa, &la, NULL, NULL) ||
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(b, i, &pb, &lb, NULL, NULL) ||
            la != lb || memcmp(pa, pb, la) != 0)
            return false;
    }
    return true;
}

static bool is_keyframe(CMSampleBufferRef sb) {
    CFArrayRef att = CMSampleBufferGetSampleAttachmentsArray(sb, false);
    if (!att || CFArrayGetCount(att) == 0) return true;
    CFBooleanRef not_sync = NULL;
    return !CFDictionaryGetValueIfPresent(CFArrayGetValueAtIndex(att, 0),
                                          kCMSampleAttachmentKey_NotSync,
                                          (const void **)&not_sync) ||
           !CFBooleanGetValue(not_sync);
}

// Appends one encoded frame. Needs no lock: VideoToolbox serializes callbacks per session,
// and venc_close only reads this state after VTCompressionSessionCompleteFrames.
static void append_sample(Encoder *e, CMSampleBufferRef sb) {
    CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sb);
    CMBlockBufferRef data = CMSampleBufferGetDataBuffer(sb);
    if (!fmt || !data) {
        fail(e, "encoder returned an empty sample");
        return;
    }
    if (!e->format) {
        e->format = (CMFormatDescriptionRef)CFRetain(fmt);
    } else if (e->format != fmt && !same_parameter_sets(e->format, fmt)) {
        fail(e, "encoder changed SPS/PPS mid-stream");
        return;
    }
    // stts/no-ctts muxing is only valid if output order == presentation order. (venc_close
    // checks the count, so strictly increasing times also mean nothing went missing.)
    const int64_t frame = CMSampleBufferGetPresentationTimeStamp(sb).value / TICKS_PER_FRAME;
    if (frame < e->next_frame || frame >= UINT32_MAX) {
        fail(e, "encoder output out of order at sample %zu", e->sizes.len);
        return;
    }
    // Interleave: a new second of video starts a new chunk, preceded by the audio so far.
    Audio *a = atomic_load(&e->audio);
    if (a && e->next_frame && frame / e->fps != (e->next_frame - 1) / e->fps) {
        pump_audio(e, a, (uint32_t)frame);
        if (atomic_load(&e->failed)) return;
    }

    const size_t total = CMBlockBufferGetDataLength(data);
    if (total == 0 || total > UINT32_MAX) {
        fail(e, "bad encoded sample size %zu", total);
        return;
    }
    for (size_t off = 0; off < total;) {
        char *p = NULL;
        size_t n = 0;
        OSStatus st = CMBlockBufferGetDataPointer(data, off, &n, NULL, &p);
        if (st != noErr || n == 0) {
            fail(e, "CMBlockBufferGetDataPointer failed (%d)", (int)st);
            return;
        }
        if (n > total - off) n = total - off;
        if (!write_all(e, p, n)) return;
        off += n;
    }
    if (!push(&e->sizes, (uint32_t)total) ||
        (is_keyframe(sb) && !push(&e->syncs, (uint32_t)e->sizes.len))) {
        fail(e, "out of memory");
        return;
    }
    e->mdat_bytes += total;
    e->next_frame = (uint32_t)frame + 1;
}

static void on_encoded(void *ctx, void *frame_ctx, OSStatus status, VTEncodeInfoFlags flags,
                       CMSampleBufferRef sb) {
    (void)frame_ctx;
    Encoder *e = ctx;
    if (status != noErr) fail(e, "hardware encode failed (%d)", (int)status);
    else if (!sb || (flags & kVTEncodeInfo_FrameDropped)) fail(e, "encoder dropped a frame");
    else if (!atomic_load(&e->failed)) append_sample(e, sb);
    atomic_fetch_add(&e->completed, 1);
}

// ---------------------------------------------------------------- setup

static CFDictionaryRef make_dict(const void **k, const void **v, CFIndex n) {
    return CFDictionaryCreate(NULL, k, v, n, &kCFTypeDictionaryKeyCallBacks,
                              &kCFTypeDictionaryValueCallBacks);
}

static OSStatus set_int(VTCompressionSessionRef s, CFStringRef key, int64_t v) {
    CFNumberRef n = CFNumberCreate(NULL, kCFNumberSInt64Type, &v);
    OSStatus st = VTSessionSetProperty(s, key, n);
    CFRelease(n);
    return st;
}

static bool create_session(Encoder *e, uint32_t bitrate) {
    const void *k[] = {kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder};
    const void *v[] = {kCFBooleanTrue};
    CFDictionaryRef spec = make_dict(k, v, 1);
    OSStatus st = VTCompressionSessionCreate(NULL, (int32_t)e->width, (int32_t)e->height,
                                             kCMVideoCodecType_H264, spec, NULL, NULL,
                                             on_encoded, e, &e->session);
    CFRelease(spec);
    if (st != noErr) {
        fail(e, "VTCompressionSessionCreate failed (%d)", (int)st);
        return false;
    }
    VTCompressionSessionRef s = e->session;

    // Required: the muxer or the picture would be wrong without these.
    if ((st = VTSessionSetProperty(s, kVTCompressionPropertyKey_AllowFrameReordering,
                                   kCFBooleanFalse)) ||
        (st = VTSessionSetProperty(s, kVTCompressionPropertyKey_ProfileLevel,
                                   kVTProfileLevel_H264_High_AutoLevel)) ||
        (st = set_int(s, kVTCompressionPropertyKey_AverageBitRate, bitrate)) ||
        (st = VTSessionSetProperty(s, kVTCompressionPropertyKey_ColorPrimaries,
                                   kCMFormatDescriptionColorPrimaries_ITU_R_709_2)) ||
        (st = VTSessionSetProperty(s, kVTCompressionPropertyKey_TransferFunction,
                                   kCMFormatDescriptionTransferFunction_ITU_R_709_2)) ||
        (st = VTSessionSetProperty(s, kVTCompressionPropertyKey_YCbCrMatrix,
                                   kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2))) {
        fail(e, "configuring encoder failed (%d)", (int)st);
        return false;
    }
    // Hints: an encoder that lacks one still produces a valid stream.
    VTSessionSetProperty(s, kVTCompressionPropertyKey_RealTime, kCFBooleanFalse);
    VTSessionSetProperty(s, kVTCompressionPropertyKey_MaximizePowerEfficiency, kCFBooleanFalse);
    VTSessionSetProperty(s, kVTCompressionPropertyKey_H264EntropyMode, kVTH264EntropyMode_CABAC);
    set_int(s, kVTCompressionPropertyKey_ExpectedFrameRate, e->fps);
    set_int(s, kVTCompressionPropertyKey_MaxKeyFrameInterval, (int64_t)e->fps * 2);
    VTCompressionSessionPrepareToEncodeFrames(s);
    return true;
}

static bool create_pool(Encoder *e) {
    int32_t w = (int32_t)e->width, h = (int32_t)e->height,
            pf = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    CFNumberRef nw = CFNumberCreate(NULL, kCFNumberSInt32Type, &w);
    CFNumberRef nh = CFNumberCreate(NULL, kCFNumberSInt32Type, &h);
    CFNumberRef nf = CFNumberCreate(NULL, kCFNumberSInt32Type, &pf);
    CFDictionaryRef surface = make_dict(NULL, NULL, 0);  // IOSurface-backed: zero-copy to HW
    const void *k[] = {kCVPixelBufferWidthKey, kCVPixelBufferHeightKey,
                       kCVPixelBufferPixelFormatTypeKey, kCVPixelBufferIOSurfacePropertiesKey};
    const void *v[] = {nw, nh, nf, surface};
    CFDictionaryRef attrs = make_dict(k, v, 4);
    CVReturn rc = CVPixelBufferPoolCreate(NULL, NULL, attrs, &e->pool);
    CFRelease(attrs);
    CFRelease(surface);
    CFRelease(nf);
    CFRelease(nh);
    CFRelease(nw);
    if (rc != kCVReturnSuccess) {
        fail(e, "CVPixelBufferPoolCreate failed (%d)", (int)rc);
        return false;
    }

    const vImage_YpCbCrPixelRange range = {16, 128, 235, 240, 235, 16, 240, 16};
    vImage_Error ve = vImageConvert_ARGBToYpCbCr_GenerateConversion(
        kvImage_ARGBToYpCbCrMatrix_ITU_R_709_2, &range, &e->to_ycc, kvImageARGB8888,
        kvImage420Yp8_CbCr8, kvImageNoFlags);
    if (ve != kvImageNoError) {
        fail(e, "vImage conversion setup failed (%ld)", (long)ve);
        return false;
    }
    return true;
}

// Releases everything. Must run after the session is drained (or before any frame).
static void destroy(Encoder *e) {
    if (e->session) {
        VTCompressionSessionInvalidate(e->session);
        CFRelease(e->session);
    }
    if (e->last) CVPixelBufferRelease(e->last);
    if (e->pool) CVPixelBufferPoolRelease(e->pool);
    if (e->format) CFRelease(e->format);
    if (e->file) fclose(e->file);
    free(e->io_buffer);  // after fclose: stdio uses it
    free(e->sizes.v);
    free(e->syncs.v);
    free(e->hold_sample.v);
    free(e->hold_extra.v);
    free_audio(atomic_load(&e->audio));
    pthread_mutex_destroy(&e->lock);
    free(e);
}

uint64_t venc_open(const uint8_t *path_ptr, size_t path_len, uint32_t width, uint32_t height,
                   uint32_t fps, uint32_t bitrate_bps) {
    tls_err[0] = 0;
    if (!path_ptr || path_len == 0 || memchr(path_ptr, 0, path_len)) {
        snprintf(tls_err, ERR_CAP, "invalid output path");
        return 0;
    }
    if (width < 2 || height < 2 || width > 16384 || height > 16384 || (width | height) & 1) {
        snprintf(tls_err, ERR_CAP, "invalid size %ux%u: need even dimensions in 2..16384",
                 width, height);
        return 0;
    }
    if (fps == 0 || fps > 1000) {
        snprintf(tls_err, ERR_CAP, "invalid fps %u: need 1..1000", fps);
        return 0;
    }
    if (bitrate_bps == 0) bitrate_bps = DEFAULT_BITRATE_BPS;
    if (bitrate_bps > MAX_BITRATE_BPS) {  // must stay ahead of any VideoToolbox call
        snprintf(tls_err, ERR_CAP, "invalid bitrate %u bps: maximum is %u", bitrate_bps,
                 MAX_BITRATE_BPS);
        return 0;
    }
    char *path = malloc(path_len + 1);
    Encoder *e = calloc(1, sizeof *e);
    if (!path || !e) {
        snprintf(tls_err, ERR_CAP, "out of memory");
        free(path);
        free(e);
        return 0;
    }
    memcpy(path, path_ptr, path_len);
    path[path_len] = 0;
    e->width = width;
    e->height = height;
    e->fps = fps;
    pthread_mutex_init(&e->lock, NULL);

    // Touch the filesystem last so a rejected configuration never truncates a file.
    bool ok = create_session(e, bitrate_bps) && create_pool(e);
    if (ok) {
        e->file = fopen(path, "wb");
        if (!e->file) {
            fail(e, "cannot open output file: %s", strerror(errno));
            ok = false;
        } else {
            e->io_buffer = malloc(IO_BUFFER_BYTES);
            if (e->io_buffer) setvbuf(e->file, e->io_buffer, _IOFBF, IO_BUFFER_BYTES);
            ok = write_file_head(e);
        }
    }
    free(path);
    if (!ok) {
        memcpy(tls_err, e->err, ERR_CAP);
        destroy(e);
        return 0;
    }
    return (uint64_t)(uintptr_t)e;
}

// ---------------------------------------------------------------- encoding

static CMTime frame_time(const Encoder *e, uint32_t index) {
    return CMTimeMake((int64_t)index * TICKS_PER_FRAME, (int32_t)(e->fps * TICKS_PER_FRAME));
}

static int32_t submit(Encoder *e, CVPixelBufferRef pb) {
    if (e->frames == UINT32_MAX) {
        set_err(e, "too many frames");
        return -1;
    }
    // Backpressure. Draining by timestamp (rather than waiting on a semaphore) cannot
    // deadlock if the encoder is holding frames for lookahead.
    if (e->submitted - atomic_load(&e->completed) >= MAX_IN_FLIGHT) {
        VTCompressionSessionCompleteFrames(e->session,
                                           frame_time(e, e->frames - MAX_IN_FLIGHT / 2));
    }
    if (atomic_load(&e->failed)) return -1;
    OSStatus st = VTCompressionSessionEncodeFrame(e->session, pb, frame_time(e, e->frames),
                                                  frame_time(e, 1), NULL, NULL, NULL);
    if (st != noErr) {
        fail(e, "VTCompressionSessionEncodeFrame failed (%d)", (int)st);
        return -1;
    }
    e->submitted++;
    e->frames++;
    return 0;
}

// Lengthens the last submitted sample by up to `count` frames, as far as MAX_HOLD_FRAMES
// allows. Returns the number of frames absorbed, or -1 on error.
static int64_t extend_last(Encoder *e, uint32_t count) {
    U32Vec *at = &e->hold_sample, *extra = &e->hold_extra;
    const uint32_t sample = e->submitted - 1;
    const bool held = at->len && at->v[at->len - 1] == sample;
    const uint32_t room = MAX_HOLD_FRAMES - 1 - (held ? extra->v[extra->len - 1] : 0);
    if (count > room) count = room;
    if (count == 0) return 0;
    if (count > UINT32_MAX - e->frames) {
        set_err(e, "too many frames");
        return -1;
    }
    if (!held && (!push(at, sample) || !push(extra, 0))) {
        fail(e, "out of memory");
        return -1;
    }
    extra->v[extra->len - 1] += count;
    e->frames += count;
    return count;
}

static bool convert(Encoder *e, const uint8_t *rgba, CVPixelBufferRef pb) {
    CVReturn rc = CVPixelBufferLockBaseAddress(pb, 0);
    if (rc != kCVReturnSuccess) {
        fail(e, "CVPixelBufferLockBaseAddress failed (%d)", (int)rc);
        return false;
    }
    const vImage_Buffer src = {(void *)(uintptr_t)rgba, e->height, e->width,
                               (size_t)e->width * 4};
    const vImage_Buffer y = {CVPixelBufferGetBaseAddressOfPlane(pb, 0), e->height, e->width,
                             CVPixelBufferGetBytesPerRowOfPlane(pb, 0)};
    const vImage_Buffer c = {CVPixelBufferGetBaseAddressOfPlane(pb, 1), e->height / 2,
                             e->width / 2, CVPixelBufferGetBytesPerRowOfPlane(pb, 1)};
    static const uint8_t rgba_to_argb[4] = {3, 0, 1, 2};
    vImage_Error ve = vImageConvert_ARGB8888To420Yp8_CbCr8(&src, &y, &c, &e->to_ycc,
                                                           rgba_to_argb, kvImageNoFlags);
    CVPixelBufferUnlockBaseAddress(pb, 0);
    if (ve != kvImageNoError) {
        fail(e, "RGBA to NV12 conversion failed (%ld)", (long)ve);
        return false;
    }
    return true;
}

int32_t venc_write_rgba(uint64_t handle, const uint8_t *rgba_ptr, size_t rgba_len) {
    Encoder *e = (Encoder *)(uintptr_t)handle;
    if (!e || atomic_load(&e->failed)) return -1;
    const size_t want = (size_t)e->width * e->height * 4;
    if (!rgba_ptr || rgba_len != want) {
        set_err(e, "frame is %zu bytes, expected %zu", rgba_len, want);
        return -1;
    }
    CVPixelBufferRef pb = NULL;
    CVReturn rc = CVPixelBufferPoolCreatePixelBuffer(NULL, e->pool, &pb);
    if (rc != kCVReturnSuccess) {
        fail(e, "CVPixelBufferPoolCreatePixelBuffer failed (%d)", (int)rc);
        return -1;
    }
    // Tag identically to the session so VideoToolbox performs no colour conversion.
    CVBufferSetAttachment(pb, kCVImageBufferColorPrimariesKey,
                          kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(pb, kCVImageBufferTransferFunctionKey,
                          kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(pb, kCVImageBufferYCbCrMatrixKey,
                          kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    if (!convert(e, rgba_ptr, pb) || submit(e, pb) != 0) {
        CVPixelBufferRelease(pb);
        return -1;
    }
    if (e->last) CVPixelBufferRelease(e->last);
    e->last = pb;
    return 0;
}

int32_t venc_repeat_last(uint64_t handle, uint32_t count) {
    Encoder *e = (Encoder *)(uintptr_t)handle;
    if (!e || atomic_load(&e->failed)) return -1;
    if (count == 0) return 0;
    if (!e->last) {
        set_err(e, "venc_repeat_last called before any frame was written");
        return -1;
    }
    while (count > 0) {
        if (e->vfr_holds) {
            const int64_t n = extend_last(e, count);
            if (n < 0) return -1;
            count -= (uint32_t)n;
            if (count == 0) break;
        }
        if (submit(e, e->last) != 0) return -1;
        count--;
    }
    return 0;
}

int32_t venc_set_vfr_holds(uint64_t handle, int32_t enable) {
    Encoder *e = (Encoder *)(uintptr_t)handle;
    if (!e || atomic_load(&e->failed)) return -1;
    if (e->vfr_holds == (enable != 0)) return 0;
    e->vfr_holds = enable != 0;
    // The keyframe interval counts encoded frames, which can now each last two seconds. Also
    // bound it in time (0 = unbounded) so seeking stays as fast as with constant frame rate.
    const double seconds = e->vfr_holds ? 2.0 : 0.0;
    CFNumberRef n = CFNumberCreate(NULL, kCFNumberDoubleType, &seconds);
    VTSessionSetProperty(e->session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, n);
    CFRelease(n);
    return 0;
}

int32_t venc_close(uint64_t handle) {
    Encoder *e = (Encoder *)(uintptr_t)handle;
    if (!e) return 0;
    tls_err[0] = 0;

    OSStatus st = VTCompressionSessionCompleteFrames(e->session, kCMTimeInvalid);
    if (st != noErr) fail(e, "flushing encoder failed (%d)", (int)st);
    else if (e->submitted == 0) fail(e, "no frames were written");
    else if (!atomic_load(&e->failed) && e->sizes.len != e->submitted)
        fail(e, "encoder returned %zu of %u frames", e->sizes.len, e->submitted);

    Audio *a = atomic_load(&e->audio);
    if (a && !atomic_load(&e->failed)) pump_audio(e, a, e->frames);

    if (!atomic_load(&e->failed)) write_file_tail(e);
    FILE *f = e->file;
    e->file = NULL;
    // Invalidate before closing so no late callback can write to a closed file.
    VTCompressionSessionInvalidate(e->session);
    CFRelease(e->session);
    e->session = NULL;
    if (fclose(f) != 0) fail(e, "closing output failed: %s", strerror(errno));

    const bool failed = atomic_load(&e->failed);
    if (failed) memcpy(tls_err, e->err, ERR_CAP);
    destroy(e);
    return failed ? -1 : 0;
}

int64_t venc_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len) {
    if (!out_ptr || out_len == 0) return 0;
    Encoder *e = (Encoder *)(uintptr_t)handle;
    if (!e) {
        size_t n = strlen(tls_err);
        if (n > out_len) n = out_len;
        memcpy(out_ptr, tls_err, n);
        return (int64_t)n;
    }
    pthread_mutex_lock(&e->lock);
    size_t n = strlen(e->err);
    if (n > out_len) n = out_len;
    memcpy(out_ptr, e->err, n);
    pthread_mutex_unlock(&e->lock);
    return (int64_t)n;
}
