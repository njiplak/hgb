// MP4 demuxer + hardware H.264 / HEVC decoder (VideoToolbox). See video_dec.h.
//
// Data flow: `moov` is parsed once into a flat sample table -> samples are read with pread and
// submitted asynchronously in decode order -> the output callback parks NV12 CVPixelBuffers in
// a small pool -> vdec_frame_at converts the one it needs to RGBA (vImage).
//
// VideoToolbox emits each frame as soon as it is decoded, so B-frame reordering is just the
// pool: frames that are displayed later than the current target wait there.

#include "video_dec.h"

#include <Accelerate/Accelerate.h>
#include <CoreFoundation/CoreFoundation.h>
#include <CoreMedia/CoreMedia.h>
#include <CoreVideo/CoreVideo.h>
#include <VideoToolbox/VideoToolbox.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define ERR_CAP 256
#define READ_AHEAD 4u                 // samples submitted beyond the requested frame
#define POOL_CAP 24u                  // H.264/HEVC reorder at most 16 frames, plus read-ahead
#define MAX_MOOV_BYTES (1ull << 30)
#define MAX_SAMPLES (1u << 30)
#define MAX_TICKS (1ll << 52)         // keeps all timestamp arithmetic exact and overflow-free
#define EARLY_SEC 0.0005              // covers timestamps rounded to milliseconds
#define NO_SAMPLE UINT32_MAX

typedef struct {
    uint64_t offset;
    int64_t pts;                      // presentation time in media ticks, edit list applied
    uint32_t size, duration;
    bool sync, checked;               // checked: `sync` was confirmed by is_seekable
} Sample;

typedef struct {
    int64_t pts;
    uint32_t sample;
} Shown;

typedef enum { FREE, PENDING, READY, FAILED } SlotState;

typedef struct {
    SlotState state;
    uint32_t sample;
    OSStatus status;
    CVPixelBufferRef image;
} Slot;

typedef struct {
    int fd;
    uint64_t file_size;
    uint32_t codec;                   // sample entry type, e.g. 'avc1'
    uint32_t width, height;           // coded picture
    uint32_t nal_length_size;         // H.264 only
    const vImage_YpCbCrToARGBMatrix *matrix;  // YCbCr to RGB
    uint32_t turns;                   // clockwise quarter turns to display it
    uint32_t timescale;
    int64_t end;                      // presentation duration in media ticks
    Sample *samples;                  // decode order
    uint32_t count;
    Shown *shown;                     // presentation order, without empty samples
    uint32_t shown_count;

    CMVideoFormatDescriptionRef format;
    VTDecompressionSessionRef session;
    uint32_t next;                    // next sample to submit

    pthread_mutex_t lock;             // guards `pool` (shared with the output callback)
    pthread_cond_t ready;
    Slot pool[POOL_CAP];

    uint8_t *rgba;                    // the last frame returned
    uint8_t *unrotated;               // only for rotated tracks
    uint32_t rgba_sample;
    char err[ERR_CAP];
} Decoder;

static _Thread_local char tls_err[ERR_CAP];

static bool fail(Decoder *d, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static bool fail(Decoder *d, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(d->err, ERR_CAP, fmt, ap);
    va_end(ap);
    return false;
}

// ---------------------------------------------------------------- boxes

typedef struct {
    const uint8_t *p;
    size_t n;
} Span;

static uint16_t rd16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }
static uint32_t rd32(const uint8_t *p) {
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}
static uint64_t rd64(const uint8_t *p) { return (uint64_t)rd32(p) << 32 | rd32(p + 4); }

#define FOURCC(s) \
    ((uint32_t)(s)[0] << 24 | (uint32_t)(s)[1] << 16 | (uint32_t)(s)[2] << 8 | (uint32_t)(s)[3])

// Pops the next child box. Returns false at the end or when the rest is malformed.
static bool next_box(Span *s, uint32_t *type, Span *body) {
    if (s->n < 8) return false;
    uint64_t size = rd32(s->p);
    size_t head = 8;
    *type = rd32(s->p + 4);
    if (size == 1) {
        if (s->n < 16) return false;
        size = rd64(s->p + 8);
        head = 16;
    } else if (size == 0) {
        size = s->n;
    }
    if (size < head || size > s->n) return false;
    *body = (Span){s->p + head, (size_t)size - head};
    s->p += size;
    s->n -= (size_t)size;
    return true;
}

static bool find_box(Span s, const char *tag, Span *body) {
    uint32_t type;
    while (next_box(&s, &type, body))
        if (type == FOURCC(tag)) return true;
    *body = (Span){0};
    return false;
}

// A full box holding `count` fixed-size entries after `head` bytes (whose last 4 are the
// count). Points `s` at the entries, or returns false if they do not fit in the box.
static bool open_table(Span *s, size_t head, size_t entry, uint32_t *count) {
    if (s->n < head) return false;
    *count = rd32(s->p + head - 4);
    s->p += head;
    s->n -= head;
    return *count <= s->n / entry;
}

static bool read_at(const Decoder *d, void *out, size_t n, uint64_t offset) {
    uint8_t *p = out;
    while (n) {
        ssize_t got = pread(d->fd, p, n < (1u << 30) ? n : (1u << 30), (off_t)offset);
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) return false;
        p += got;
        n -= (size_t)got;
        offset += (uint64_t)got;
    }
    return true;
}

// Finds `moov` before or after `mdat` and reads it into memory.
static bool read_moov(Decoder *d, uint8_t **out, Span *moov) {
    for (uint64_t at = 0; at + 8 <= d->file_size;) {
        uint8_t h[16];
        if (!read_at(d, h, 8, at)) return fail(d, "read failed: %s", strerror(errno));
        uint64_t size = rd32(h), head = 8;
        if (size == 1) {
            if (d->file_size - at < 16 || !read_at(d, h + 8, 8, at + 8)) break;
            size = rd64(h + 8);
            head = 16;
        } else if (size == 0) {
            size = d->file_size - at;
        }
        const bool is_moov = rd32(h + 4) == FOURCC("moov");
        if (size < head || size > d->file_size - at)
            return fail(d, "not a complete MP4 file (bad box at byte %llu)",
                        (unsigned long long)at);
        if (is_moov) {
            size -= head;
            if (size > MAX_MOOV_BYTES) return fail(d, "MP4 index is too large");
            *out = malloc((size_t)size + 1);
            if (!*out) return fail(d, "out of memory");
            if (!read_at(d, *out, (size_t)size, at + head))
                return fail(d, "read failed: %s", strerror(errno));
            *moov = (Span){*out, (size_t)size};
            return true;
        }
        at += size;
    }
    return fail(d, "not an MP4 file (no moov box)");
}

// ---------------------------------------------------------------- sample table

static bool load_sizes(Decoder *d, Span stbl) {
    Span s;
    if (!find_box(stbl, "stsz", &s) || s.n < 12) return fail(d, "missing or corrupt stsz box");
    const uint32_t fixed = rd32(s.p + 4), count = rd32(s.p + 8);
    if (count == 0) return fail(d, "video track has no samples (fragmented MP4 is not supported)");
    if (count > MAX_SAMPLES || (fixed ? count > d->file_size / fixed : count > (s.n - 12) / 4))
        return fail(d, "corrupt stsz box");
    d->samples = calloc(count, sizeof *d->samples);
    if (!d->samples) return fail(d, "out of memory");
    d->count = count;
    for (uint32_t i = 0; i < count; i++)
        d->samples[i].size = fixed ? fixed : rd32(s.p + 12 + (size_t)i * 4);
    return true;
}

static bool load_offsets(Decoder *d, Span stbl) {
    Span map, off;
    uint32_t runs, chunks;
    if (!find_box(stbl, "stsc", &map) || !open_table(&map, 8, 12, &runs))
        return fail(d, "missing or corrupt stsc box");
    size_t width = 4;
    if (!find_box(stbl, "stco", &off)) {
        width = 8;
        if (!find_box(stbl, "co64", &off)) return fail(d, "missing stco/co64 box");
    }
    if (!open_table(&off, 8, width, &chunks)) return fail(d, "corrupt chunk offsets");

    uint32_t i = 0, run = 0;
    for (uint32_t c = 0; c < chunks && i < d->count; c++) {
        while (run + 1 < runs && rd32(map.p + (size_t)(run + 1) * 12) <= c + 1) run++;
        if (run >= runs || rd32(map.p) != 1) return fail(d, "corrupt stsc box");
        const uint8_t *r = map.p + (size_t)run * 12;
        if (rd32(r + 8) != 1) return fail(d, "video tracks that switch formats are not supported");
        uint64_t at = width == 4 ? rd32(off.p + (size_t)c * 4) : rd64(off.p + (size_t)c * 8);
        for (uint32_t k = rd32(r + 4); k && i < d->count; k--, i++) {
            Sample *s = &d->samples[i];
            if (at > d->file_size || s->size > d->file_size - at)
                return fail(d, "file is truncated: sample %u lies past its end", i);
            s->offset = at;
            at += s->size;
        }
    }
    return i == d->count || fail(d, "corrupt chunk table: %u of %u samples located", i, d->count);
}

static bool load_times(Decoder *d, Span stbl) {
    Span s;
    uint32_t entries, i = 0, delta = 0;
    if (!find_box(stbl, "stts", &s) || !open_table(&s, 8, 8, &entries) || entries == 0)
        return fail(d, "missing or corrupt stts box");
    int64_t dts = 0;
    for (uint32_t e = 0; i < d->count; e++) {
        // A table that ends early keeps its last duration.
        uint32_t n = d->count - i;
        if (e < entries) {
            const uint32_t run = rd32(s.p + (size_t)e * 8);
            delta = rd32(s.p + (size_t)e * 8 + 4);
            if (run < n) n = run;
        }
        for (; n; n--, i++) {
            d->samples[i].pts = dts;
            d->samples[i].duration = delta;
            dts += delta;
        }
        if (dts > MAX_TICKS) return fail(d, "corrupt stts box");
    }

    if (find_box(stbl, "ctts", &s)) {
        if (!open_table(&s, 8, 8, &entries)) return fail(d, "corrupt ctts box");
        i = 0;
        for (uint32_t e = 0; e < entries; e++) {
            // Version 1 offsets are signed. Some version 0 writers store negative ones too, and
            // no real unsigned offset reaches 2^31, so reading both as signed is right.
            const int32_t offset = (int32_t)rd32(s.p + (size_t)e * 8 + 4);
            for (uint32_t n = rd32(s.p + (size_t)e * 8); n && i < d->count; n--)
                d->samples[i++].pts += offset;
        }
    }

    if (find_box(stbl, "stss", &s)) {
        if (!open_table(&s, 8, 4, &entries)) return fail(d, "corrupt stss box");
        for (uint32_t e = 0; e < entries; e++) {
            const uint32_t n = rd32(s.p + (size_t)e * 4);
            if (n >= 1 && n <= d->count) d->samples[n - 1].sync = true;
        }
    } else {
        for (i = 0; i < d->count; i++) d->samples[i].sync = true;
    }
    d->samples[0].sync = true;  // the only place decoding can start if the table is bogus
    return true;
}

// Maps media time to presentation time: B-frame files rely on an edit to start at zero. Uses
// leading empty edits (a delay) and the first real edit. Sets `*limit` to the edit's end.
static bool apply_edits(Decoder *d, Span trak, uint32_t movie_timescale, int64_t *limit) {
    Span edts, s;
    uint32_t entries;
    *limit = INT64_MAX;
    if (!find_box(trak, "edts", &edts) || !find_box(edts, "elst", &s) || s.n < 8) return true;
    const bool wide = s.p[0] == 1;
    const size_t entry = wide ? 20 : 12;
    if (!open_table(&s, 8, entry, &entries)) return fail(d, "corrupt elst box");

    double delay = 0;  // seconds
    for (uint32_t e = 0; e < entries; e++) {
        const uint8_t *p = s.p + e * entry;
        const double length =
            (double)(wide ? rd64(p) : rd32(p)) / (movie_timescale ? movie_timescale : 1);
        const int64_t start = wide ? (int64_t)rd64(p + 8) : (int32_t)rd32(p + 4);
        if (start == -1) {
            delay += length;
            continue;
        }
        const double delay_ticks = delay * d->timescale, length_ticks = length * d->timescale;
        if (start < 0 || start > MAX_TICKS || delay_ticks > (double)MAX_TICKS)
            return fail(d, "corrupt elst box");
        const int64_t shift = llround(delay_ticks) - start;
        for (uint32_t i = 0; i < d->count; i++) d->samples[i].pts += shift;
        // Rounded up: a coarse movie timescale must not cut off the last frame.
        if (length > 0 && length_ticks < (double)MAX_TICKS)
            *limit = llround(delay_ticks) + (int64_t)ceil(length_ticks);
        break;
    }
    return true;
}

static int by_pts(const void *a, const void *b) {
    const Shown *x = a, *y = b;
    if (x->pts != y->pts) return x->pts < y->pts ? -1 : 1;
    return x->sample < y->sample ? -1 : x->sample > y->sample;
}

static bool build_order(Decoder *d, int64_t limit) {
    d->shown = malloc(d->count * sizeof *d->shown);
    if (!d->shown) return fail(d, "out of memory");
    bool sorted = true;
    for (uint32_t i = 0; i < d->count; i++) {
        const Sample *s = &d->samples[i];
        if (s->size == 0) continue;  // "nothing changed": the previous frame stays visible
        if (d->shown_count && s->pts < d->shown[d->shown_count - 1].pts) sorted = false;
        d->shown[d->shown_count++] = (Shown){s->pts, i};
        if (s->pts + s->duration > d->end) d->end = s->pts + s->duration;
    }
    if (!d->shown_count) return fail(d, "video track has only empty samples");
    if (!sorted) qsort(d->shown, d->shown_count, sizeof *d->shown, by_pts);
    if (d->end > limit) d->end = limit;
    return true;
}

// ---------------------------------------------------------------- track

static CFDictionaryRef make_dict(const void **k, const void **v, CFIndex n) {
    return CFDictionaryCreate(NULL, k, v, n, &kCFTypeDictionaryKeyCallBacks,
                              &kCFTypeDictionaryValueCallBacks);
}

static const vImage_YpCbCrToARGBMatrix BT2020 = {1, 1.4746f, -0.571353f, -0.164553f, 1.8814f};

// The YCbCr matrix of the bitstream itself, or NULL if untagged. CoreMedia only extracts it when
// a format description is made from bare parameter sets.
static CFStringRef copy_stream_matrix(CMVideoFormatDescriptionRef format, bool hevc) {
    OSStatus (*const get)(CMFormatDescriptionRef, size_t, const uint8_t **, size_t *, size_t *,
                          int *) = hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex
                                        : CMVideoFormatDescriptionGetH264ParameterSetAtIndex;
    const uint8_t *sets[32];
    size_t sizes[32], count = 0;
    int nal_length = 0;
    if (get(format, 0, NULL, NULL, &count, &nal_length) != noErr || count == 0 || count > 32)
        return NULL;
    for (size_t i = 0; i < count; i++)
        if (get(format, i, &sets[i], &sizes[i], NULL, NULL) != noErr) return NULL;
    CMVideoFormatDescriptionRef bare = NULL;
    const OSStatus st =
        hevc ? CMVideoFormatDescriptionCreateFromHEVCParameterSets(NULL, count, sets, sizes,
                                                                   nal_length, NULL, &bare)
             : CMVideoFormatDescriptionCreateFromH264ParameterSets(NULL, count, sets, sizes,
                                                                   nal_length, &bare);
    if (st != noErr) return NULL;
    CFTypeRef m = CMFormatDescriptionGetExtension(bare, kCMFormatDescriptionExtension_YCbCrMatrix);
    if (m && CFGetTypeID(m) == CFStringGetTypeID()) CFRetain(m);
    else m = NULL;
    CFRelease(bare);
    return m;
}

// VideoToolbox guesses the matrix of decoded pictures from their size, so find the real one:
// from the colr box, else the bitstream, else the convention for untagged video that browsers
// follow, BT.709 for HD and BT.601 below.
static const vImage_YpCbCrToARGBMatrix *find_matrix(const Decoder *d, Span children, bool hevc) {
    Span colr;
    uint32_t type;
    while (next_box(&children, &type, &colr)) {
        if (type != FOURCC("colr") || colr.n < 10) continue;
        const uint32_t kind = rd32(colr.p);
        if (kind != FOURCC("nclx") && kind != FOURCC("nclc")) continue;
        switch (rd16(colr.p + 8)) {  // ISO 23091-2 matrix coefficients
        case 1: return kvImage_YpCbCrToARGBMatrix_ITU_R_709_2;
        case 5:
        case 6: return kvImage_YpCbCrToARGBMatrix_ITU_R_601_4;
        case 9: return &BT2020;
        default: break;
        }
    }
    const vImage_YpCbCrToARGBMatrix *found = d->height < 720
                                                 ? kvImage_YpCbCrToARGBMatrix_ITU_R_601_4
                                                 : kvImage_YpCbCrToARGBMatrix_ITU_R_709_2;
    CFStringRef m = copy_stream_matrix(d->format, hevc);
    if (!m) return found;
    if (CFEqual(m, kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2))
        found = kvImage_YpCbCrToARGBMatrix_ITU_R_709_2;
    else if (CFEqual(m, kCMFormatDescriptionYCbCrMatrix_ITU_R_601_4))
        found = kvImage_YpCbCrToARGBMatrix_ITU_R_601_4;
    else if (CFEqual(m, kCMFormatDescriptionYCbCrMatrix_ITU_R_2020))
        found = &BT2020;
    CFRelease(m);
    return found;
}

// Builds the format description from the avcC/hvcC box, which VideoToolbox parses itself.
static bool load_format(Decoder *d, Span entry) {
    const bool hevc = d->codec == FOURCC("hvc1") || d->codec == FOURCC("hev1");
    if (entry.n < 78) return fail(d, "corrupt stsd box");
    d->width = rd16(entry.p + 24);
    d->height = rd16(entry.p + 26);
    if (!d->width || !d->height || d->width > 16384 || d->height > 16384)
        return fail(d, "invalid video size %ux%u", d->width, d->height);
    const Span children = {entry.p + 78, entry.n - 78};
    Span config;
    if (!find_box(children, hevc ? "hvcC" : "avcC", &config) || config.n < 7)
        return fail(d, "missing or corrupt %s box", hevc ? "hvcC" : "avcC");

    if (!hevc) d->nal_length_size = (config.p[4] & 3u) + 1;

    CFDataRef data = CFDataCreate(NULL, config.p, (CFIndex)config.n);
    const void *ak[] = {hevc ? CFSTR("hvcC") : CFSTR("avcC")}, *av[] = {data};
    CFDictionaryRef atoms = make_dict(ak, av, 1);
    const void *k[] = {kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms};
    const void *v[] = {atoms};
    CFDictionaryRef extensions = make_dict(k, v, 1);
    OSStatus st = CMVideoFormatDescriptionCreate(
        NULL, hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264, (int32_t)d->width,
        (int32_t)d->height, extensions, &d->format);
    CFRelease(extensions);
    CFRelease(atoms);
    CFRelease(data);
    if (st != noErr) return fail(d, "unusable video format (%d)", (int)st);
    d->matrix = find_matrix(d, children, hevc);
    return true;
}

// Clockwise quarter turns from the tkhd matrix; anything but a pure rotation counts as none.
static uint32_t read_rotation(Span trak) {
    Span s;
    if (!find_box(trak, "tkhd", &s) || s.n < 4) return 0;
    const size_t at = s.p[0] == 1 ? 52 : 40;
    if (s.n < at + 36) return 0;
    const int32_t a = (int32_t)rd32(s.p + at), b = (int32_t)rd32(s.p + at + 4),
                  c = (int32_t)rd32(s.p + at + 12), e = (int32_t)rd32(s.p + at + 16);
    if (a == 0 && e == 0 && b > 0 && c < 0) return 1;
    if (b == 0 && c == 0 && a < 0 && e < 0) return 2;
    if (a == 0 && e == 0 && b < 0 && c > 0) return 3;
    return 0;
}

static bool load_track(Decoder *d, Span trak, uint32_t movie_timescale) {
    Span mdia, mdhd, minf, stbl, stsd, entry;
    uint32_t type;
    if (!find_box(trak, "mdia", &mdia) || !find_box(mdia, "minf", &minf) ||
        !find_box(minf, "stbl", &stbl) || !find_box(stbl, "stsd", &stsd) || stsd.n < 8)
        return fail(d, "corrupt video track");
    stsd = (Span){stsd.p + 8, stsd.n - 8};
    if (!next_box(&stsd, &type, &entry)) return fail(d, "corrupt stsd box");
    d->codec = type;
    if (type != FOURCC("avc1") && type != FOURCC("avc3") && type != FOURCC("hvc1") &&
        type != FOURCC("hev1")) {
        char name[5] = {0};
        for (int i = 0; i < 4; i++) {
            const char c = (char)(type >> (24 - i * 8));
            name[i] = c >= ' ' && c <= '~' ? c : '?';
        }
        return fail(d, "unsupported video codec '%s': only H.264 and HEVC are supported", name);
    }
    const size_t at = find_box(mdia, "mdhd", &mdhd) && mdhd.n && mdhd.p[0] == 1 ? 20 : 12;
    if (mdhd.n < at + 4 || (d->timescale = rd32(mdhd.p + at)) == 0)
        return fail(d, "missing or corrupt mdhd box");
    d->turns = read_rotation(trak);

    int64_t limit;
    return load_format(d, entry) && load_sizes(d, stbl) && load_offsets(d, stbl) &&
           load_times(d, stbl) && apply_edits(d, trak, movie_timescale, &limit) &&
           build_order(d, limit);
}

static bool load_movie(Decoder *d, Span moov) {
    Span mvhd, s = moov, trak, mdia, hdlr;
    uint32_t movie_timescale = 0, type;
    if (find_box(moov, "mvhd", &mvhd) && mvhd.n) {
        const size_t at = mvhd.p[0] == 1 ? 20 : 12;
        if (mvhd.n >= at + 4) movie_timescale = rd32(mvhd.p + at);
    }
    while (next_box(&s, &type, &trak))
        if (type == FOURCC("trak") && find_box(trak, "mdia", &mdia) &&
            find_box(mdia, "hdlr", &hdlr) && hdlr.n >= 12 && rd32(hdlr.p + 8) == FOURCC("vide"))
            return load_track(d, trak, movie_timescale);
    return fail(d, "file has no video track");
}

// ---------------------------------------------------------------- frame pool

// Call with the lock held.
static Slot *find_slot(Decoder *d, uint32_t sample) {
    for (uint32_t i = 0; i < POOL_CAP; i++)
        if (d->pool[i].state != FREE && d->pool[i].sample == sample) return &d->pool[i];
    return NULL;
}

static void release_slot(Slot *s) {
    if (s->image) CVPixelBufferRelease(s->image);
    *s = (Slot){0};
}

// Waits until VideoToolbox holds no frame of ours, then empties the pool.
static void drain(Decoder *d) {
    if (d->session) VTDecompressionSessionWaitForAsynchronousFrames(d->session);
    pthread_mutex_lock(&d->lock);
    for (uint32_t i = 0; i < POOL_CAP; i++) release_slot(&d->pool[i]);
    pthread_mutex_unlock(&d->lock);
}

// Drops finished frames that are displayed before `pts`: playback has moved past them.
static void prune(Decoder *d, int64_t pts) {
    pthread_mutex_lock(&d->lock);
    for (uint32_t i = 0; i < POOL_CAP; i++) {
        Slot *s = &d->pool[i];
        if (s->state > PENDING && d->samples[s->sample].pts < pts) release_slot(s);
    }
    pthread_mutex_unlock(&d->lock);
}

// Reserves a slot for `sample`. A full pool (only possible with bogus timestamps) gives up the
// finished frame that is needed last, or fails for read-ahead.
static bool reserve(Decoder *d, uint32_t sample, bool required) {
    for (int attempt = 0; attempt < 2; attempt++) {
        pthread_mutex_lock(&d->lock);
        Slot *pick = NULL;
        for (uint32_t i = 0; i < POOL_CAP; i++) {
            Slot *s = &d->pool[i];
            if (s->state == FREE) {
                pick = s;
                break;
            }
            if (required && s->state != PENDING &&
                (!pick || d->samples[s->sample].pts > d->samples[pick->sample].pts))
                pick = s;
        }
        if (pick) {
            release_slot(pick);
            pick->state = PENDING;
            pick->sample = sample;
        }
        pthread_mutex_unlock(&d->lock);
        if (pick || !required) return pick != NULL;
        VTDecompressionSessionWaitForAsynchronousFrames(d->session);
    }
    return false;
}

static void finish(Decoder *d, uint32_t sample, OSStatus status, CVImageBufferRef image) {
    pthread_mutex_lock(&d->lock);
    Slot *s = find_slot(d, sample);
    if (s && s->state == PENDING) {
        s->state = image ? READY : FAILED;
        s->status = status;
        s->image = image ? CVPixelBufferRetain(image) : NULL;
        pthread_cond_signal(&d->ready);
    }
    pthread_mutex_unlock(&d->lock);
}

static void on_decoded(void *ctx, void *frame_ctx, OSStatus status, VTDecodeInfoFlags flags,
                       CVImageBufferRef image, CMTime pts, CMTime duration) {
    (void)flags;
    (void)pts;
    (void)duration;
    const uint32_t sample = (uint32_t)(uintptr_t)frame_ctx;
    if (sample != NO_SAMPLE) finish(ctx, sample, status, status == noErr ? image : NULL);
}

// ---------------------------------------------------------------- session

static bool create_session(Decoder *d) {
    // Native 8-bit NV12 in either range, so VideoToolbox converts nothing for ordinary files.
    const int32_t formats[] = {kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                               kCVPixelFormatType_420YpCbCr8BiPlanarFullRange};
    const int32_t w = (int32_t)d->width, h = (int32_t)d->height;
    CFNumberRef f[2] = {CFNumberCreate(NULL, kCFNumberSInt32Type, &formats[0]),
                        CFNumberCreate(NULL, kCFNumberSInt32Type, &formats[1])};
    CFArrayRef list = CFArrayCreate(NULL, (const void **)f, 2, &kCFTypeArrayCallBacks);
    CFNumberRef nw = CFNumberCreate(NULL, kCFNumberSInt32Type, &w);
    CFNumberRef nh = CFNumberCreate(NULL, kCFNumberSInt32Type, &h);
    CFDictionaryRef surface = make_dict(NULL, NULL, 0);
    const void *k[] = {kCVPixelBufferPixelFormatTypeKey, kCVPixelBufferWidthKey,
                       kCVPixelBufferHeightKey, kCVPixelBufferIOSurfacePropertiesKey};
    const void *v[] = {list, nw, nh, surface};
    CFDictionaryRef attrs = make_dict(k, v, 4);
    const VTDecompressionOutputCallbackRecord cb = {on_decoded, d};
    OSStatus st = VTDecompressionSessionCreate(NULL, d->format, NULL, attrs, &cb, &d->session);
    CFRelease(attrs);
    CFRelease(surface);
    CFRelease(nh);
    CFRelease(nw);
    CFRelease(list);
    CFRelease(f[1]);
    CFRelease(f[0]);
    if (st != noErr) {
        d->session = NULL;
        return fail(d, "cannot create video decoder (%d)", (int)st);
    }
    VTSessionSetProperty(d->session, kVTDecompressionPropertyKey_RealTime, kCFBooleanFalse);
    return true;
}

static void destroy_session(Decoder *d) {
    drain(d);
    if (!d->session) return;
    VTDecompressionSessionInvalidate(d->session);
    CFRelease(d->session);
    d->session = NULL;
}

static OSStatus submit(Decoder *d, uint32_t i, bool keep) {
    const Sample *s = &d->samples[i];
    CMBlockBufferRef block = NULL;
    CMSampleBufferRef sb = NULL;
    char *p = NULL;
    const size_t size = s->size;
    OSStatus st = CMBlockBufferCreateWithMemoryBlock(NULL, NULL, size, NULL, NULL, 0, size,
                                                     kCMBlockBufferAssureMemoryNowFlag, &block);
    if (st == noErr) st = CMBlockBufferGetDataPointer(block, 0, NULL, NULL, &p);
    if (st == noErr && !read_at(d, p, size, s->offset)) st = kVTVideoDecoderBadDataErr;
    if (st == noErr) {
        const CMSampleTimingInfo time = {CMTimeMake(s->duration, (int32_t)d->timescale),
                                         CMTimeMake(s->pts, (int32_t)d->timescale),
                                         kCMTimeInvalid};
        st = CMSampleBufferCreateReady(NULL, block, d->format, 1, 1, &time, 1, &size, &sb);
    }
    if (st == noErr) {
        VTDecodeFrameFlags flags = kVTDecodeFrame_EnableAsynchronousDecompression;
        if (!keep) flags |= kVTDecodeFrame_DoNotOutputFrame;
        st = VTDecompressionSessionDecodeFrame(
            d->session, sb, flags, (void *)(uintptr_t)(keep ? i : NO_SAMPLE), NULL);
    }
    if (sb) CFRelease(sb);
    if (block) CFRelease(block);
    return st;
}

// Submits sample `d->next`, keeping its picture if it is displayed at or after `target`.
// Returns false if read-ahead has to stop because the pool is full.
static bool advance(Decoder *d, uint32_t target) {
    const uint32_t i = d->next;
    const Sample *s = &d->samples[i];
    if (s->size) {
        const bool keep = i == target || s->pts >= d->samples[target].pts;
        const bool reserved = keep && reserve(d, i, i <= target);
        if (keep && !reserved && i > target) return false;
        // An error in a frame nobody asked for only matters if it breaks the target too. After a
        // seek to an open-GOP keyframe, its leading pictures even have to fail.
        const OSStatus st = submit(d, i, reserved);
        if (st != noErr && reserved) finish(d, i, st, NULL);
    }
    d->next++;
    return true;
}

// Whether decoding can start at a sync sample. H.264 files also list open-GOP recovery points,
// where VideoToolbox refuses to start: it needs a real IDR picture.
static bool is_seekable(Decoder *d, uint32_t i) {
    Sample *s = &d->samples[i];
    if (!s->sync || !s->size) return false;
    if (s->checked || CMFormatDescriptionGetMediaSubType(d->format) != kCMVideoCodecType_H264)
        return true;
    s->checked = true;
    s->sync = false;
    const uint32_t n = d->nal_length_size;
    for (uint64_t at = 0; at + n < s->size;) {
        uint8_t h[5];
        if (!read_at(d, h, n + 1, s->offset + at)) break;
        uint32_t length = 0;
        for (uint32_t k = 0; k < n; k++) length = length << 8 | h[k];
        const uint8_t type = h[n] & 0x1F;
        if (type == 5) return s->sync = true;
        if (type == 1) break;
        at += (uint64_t)n + length;
    }
    return false;
}

// The keyframe to start from: at or before `target` in both decode and display order, because
// frames displayed before an open-GOP keyframe also need the previous group.
static uint32_t seek_point(Decoder *d, uint32_t target) {
    uint32_t nearest = NO_SAMPLE;
    for (uint32_t i = target + 1; i-- > 0;) {
        if (!is_seekable(d, i)) continue;
        if (d->samples[i].pts <= d->samples[target].pts) return i;
        if (nearest == NO_SAMPLE) nearest = i;
    }
    return nearest == NO_SAMPLE ? 0 : nearest;
}

// Returns the retained picture of sample `target`, or NULL and a status.
static CVPixelBufferRef await_picture(Decoder *d, uint32_t target, OSStatus *status) {
    CVPixelBufferRef image = NULL;
    *status = kVTVideoDecoderMalfunctionErr;
    pthread_mutex_lock(&d->lock);
    Slot *s = find_slot(d, target);
    if (s && s->state == PENDING) {
        const struct timespec patience = {5, 0};
        while ((s = find_slot(d, target)) && s->state == PENDING &&
               pthread_cond_timedwait_relative_np(&d->ready, &d->lock, &patience) == 0) {}
        s = find_slot(d, target);
    }
    if (s && s->state == READY) image = CVPixelBufferRetain(s->image);
    else if (s && s->state == FAILED && s->status != noErr) *status = s->status;
    pthread_mutex_unlock(&d->lock);
    return image;
}

static CVPixelBufferRef decode(Decoder *d, uint32_t target) {
    OSStatus status = noErr;
    // The second attempt uses a new session: the system may invalidate one at any time.
    for (int attempt = 0; attempt < 2; attempt++) {
        if (!d->session && !create_session(d)) return NULL;
        prune(d, d->samples[target].pts);
        pthread_mutex_lock(&d->lock);
        const bool pooled = find_slot(d, target) != NULL;
        pthread_mutex_unlock(&d->lock);

        bool sequential = true;
        if (!pooled) {
            const uint32_t key = seek_point(d, target);
            if (target < d->next || key > d->next) {
                drain(d);
                sequential = false;
                d->next = key;
            }
            while (d->next <= target) advance(d, target);
        }
        // Not after a jump: the next request is probably somewhere else again.
        for (uint32_t n = READ_AHEAD; sequential && n && d->next < d->count &&
                                      d->next - 1 < target + READ_AHEAD; n--)
            if (!advance(d, target)) break;

        CVPixelBufferRef image = await_picture(d, target, &status);
        if (image) return image;
        destroy_session(d);
        d->next = d->count;  // forces a seek
    }
    fail(d, "decoding sample %u failed (%d)", target, (int)status);
    return NULL;
}

// ---------------------------------------------------------------- colour

static bool to_rgba(Decoder *d, CVPixelBufferRef image) {
    const OSType format = CVPixelBufferGetPixelFormatType(image);
    const bool full = format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange;
    if ((!full && format != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) ||
        CVPixelBufferGetWidth(image) != d->width || CVPixelBufferGetHeight(image) != d->height)
        return fail(d, "decoder returned an unexpected picture format");

    const vImage_YpCbCrPixelRange video_range = {16, 128, 235, 240, 255, 0, 255, 0};
    const vImage_YpCbCrPixelRange full_range = {0, 128, 255, 255, 255, 0, 255, 0};
    vImage_YpCbCrToARGB conversion;
    vImage_Error ve = vImageConvert_YpCbCrToARGB_GenerateConversion(
        d->matrix, full ? &full_range : &video_range, &conversion, kvImage420Yp8_CbCr8,
        kvImageARGB8888, kvImageNoFlags);

    CVReturn rc = CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
    if (rc != kCVReturnSuccess) return fail(d, "cannot access decoded picture (%d)", (int)rc);
    const vImage_Buffer y = {CVPixelBufferGetBaseAddressOfPlane(image, 0), d->height, d->width,
                             CVPixelBufferGetBytesPerRowOfPlane(image, 0)};
    const vImage_Buffer c = {CVPixelBufferGetBaseAddressOfPlane(image, 1), (d->height + 1) / 2,
                             (d->width + 1) / 2, CVPixelBufferGetBytesPerRowOfPlane(image, 1)};
    const vImage_Buffer upright = {d->turns ? d->unrotated : d->rgba, d->height, d->width,
                                   (size_t)d->width * 4};
    static const uint8_t argb_to_rgba[4] = {1, 2, 3, 0};
    if (ve == kvImageNoError)
        ve = vImageConvert_420Yp8_CbCr8ToARGB8888(&y, &c, &upright, &conversion, argb_to_rgba, 255,
                                                  kvImageNoFlags);
    CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
    if (ve == kvImageNoError && d->turns) {
        const bool swap = d->turns & 1;
        const uint32_t w = swap ? d->height : d->width, h = swap ? d->width : d->height;
        const vImage_Buffer out = {d->rgba, h, w, (size_t)w * 4};
        ve = vImageRotate90_ARGB8888(&upright, &out, (uint8_t)(4 - d->turns),
                                     (uint8_t[4]){0, 0, 0, 255}, kvImageNoFlags);
    }
    return ve == kvImageNoError || fail(d, "colour conversion failed (%ld)", (long)ve);
}

// ---------------------------------------------------------------- API

static void destroy(Decoder *d) {
    destroy_session(d);
    if (d->format) CFRelease(d->format);
    if (d->fd >= 0) close(d->fd);
    free(d->samples);
    free(d->shown);
    free(d->rgba);
    free(d->unrotated);
    pthread_cond_destroy(&d->ready);
    pthread_mutex_destroy(&d->lock);
    free(d);
}

static bool open_file(Decoder *d, const char *path) {
    struct stat sb;
    d->fd = open(path, O_RDONLY | O_CLOEXEC);
    if (d->fd < 0 || fstat(d->fd, &sb) != 0)
        return fail(d, "cannot open video file: %s", strerror(errno));
    if (!S_ISREG(sb.st_mode)) return fail(d, "not a regular file");
    d->file_size = (uint64_t)sb.st_size;

    uint8_t *bytes = NULL;
    Span moov;
    const bool ok = read_moov(d, &bytes, &moov) && load_movie(d, moov);
    free(bytes);
    if (!ok) return false;
    const size_t size = (size_t)d->width * d->height * 4;
    d->rgba = malloc(size);
    if (d->turns) d->unrotated = malloc(size);
    if (!d->rgba || (d->turns && !d->unrotated)) return fail(d, "out of memory");
    return create_session(d);
}

uint64_t vdec_open(const uint8_t *path_ptr, size_t path_len) {
    tls_err[0] = 0;
    if (!path_ptr || path_len == 0 || memchr(path_ptr, 0, path_len)) {
        snprintf(tls_err, ERR_CAP, "invalid video path");
        return 0;
    }
    char *path = malloc(path_len + 1);
    Decoder *d = calloc(1, sizeof *d);
    if (!path || !d) {
        snprintf(tls_err, ERR_CAP, "out of memory");
        free(path);
        free(d);
        return 0;
    }
    memcpy(path, path_ptr, path_len);
    path[path_len] = 0;
    d->fd = -1;
    d->rgba_sample = NO_SAMPLE;
    pthread_mutex_init(&d->lock, NULL);
    pthread_cond_init(&d->ready, NULL);
    const bool ok = open_file(d, path);
    free(path);
    if (!ok) {
        memcpy(tls_err, d->err, ERR_CAP);
        destroy(d);
        return 0;
    }
    return (uint64_t)(uintptr_t)d;
}

void vdec_close(uint64_t handle) {
    if (handle) destroy((Decoder *)(uintptr_t)handle);
}

int32_t vdec_info(uint64_t handle, uint32_t *out_width, uint32_t *out_height,
                  uint64_t *out_duration_us, uint32_t *out_fps_num, uint32_t *out_fps_den) {
    const Decoder *d = (const Decoder *)(uintptr_t)handle;
    if (!d || !out_width || !out_height || !out_duration_us || !out_fps_num || !out_fps_den)
        return -1;
    const bool swap = d->turns & 1;
    *out_width = swap ? d->height : d->width;
    *out_height = swap ? d->width : d->height;
    *out_duration_us = d->end > 0 ? (uint64_t)llround((double)d->end * 1e6 / d->timescale) : 0;

    // samples / total duration, which is exact when the frame rate is constant.
    uint64_t den = 0, num = (uint64_t)d->count * d->timescale;
    for (uint32_t i = 0; i < d->count; i++) den += d->samples[i].duration;
    if (den == 0) den = d->timescale;
    uint64_t a = num, b = den;
    while (b) {
        const uint64_t t = a % b;
        a = b;
        b = t;
    }
    num /= a;
    den /= a;
    while (num > UINT32_MAX || den > UINT32_MAX) {
        num = (num + 1) / 2;
        den = (den + 1) / 2;
    }
    *out_fps_num = (uint32_t)num;
    *out_fps_den = (uint32_t)den;
    return 0;
}

// The last sample displayed at or before `time_sec`.
static uint32_t visible_sample(const Decoder *d, double time_sec) {
    const double ticks = floor((time_sec + EARLY_SEC) * d->timescale);
    int64_t at = ticks <= 0 ? 0 : ticks >= (double)d->end ? d->end - 1 : (int64_t)ticks;
    uint32_t lo = 0, hi = d->shown_count;  // first entry after `at`
    while (lo < hi) {
        const uint32_t mid = lo + (hi - lo) / 2;
        if (d->shown[mid].pts <= at) lo = mid + 1;
        else hi = mid;
    }
    return d->shown[lo ? lo - 1 : 0].sample;
}

int32_t vdec_frame_at(uint64_t handle, double time_sec, uint8_t *rgba_ptr, size_t rgba_len) {
    Decoder *d = (Decoder *)(uintptr_t)handle;
    if (!d) return -1;
    const size_t want = (size_t)d->width * d->height * 4;
    if (!rgba_ptr || rgba_len != want) {
        fail(d, "buffer is %zu bytes, expected %zu", rgba_len, want);
        return -1;
    }
    if (isnan(time_sec)) {
        fail(d, "invalid time");
        return -1;
    }
    const uint32_t sample = visible_sample(d, time_sec);
    if (sample != d->rgba_sample) {
        CVPixelBufferRef image = decode(d, sample);
        if (!image) return -1;
        d->rgba_sample = NO_SAMPLE;
        const bool ok = to_rgba(d, image);
        CVPixelBufferRelease(image);
        if (!ok) return -1;
        d->rgba_sample = sample;
    }
    memcpy(rgba_ptr, d->rgba, want);
    return 0;
}

int64_t vdec_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len) {
    if (!out_ptr || out_len == 0) return 0;
    const Decoder *d = (const Decoder *)(uintptr_t)handle;
    const char *err = d ? d->err : tls_err;
    size_t n = strlen(err);
    if (n > out_len) n = out_len;
    memcpy(out_ptr, err, n);
    return (int64_t)n;
}
