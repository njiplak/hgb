// Standalone test for video_dec: encodes numbered 1080p clips with video_enc, then checks every
// decoded frame against its source, sequentially and with random seeks. Then repeats the seeks
// on small files that other encoders and muxers would produce (B-frames, open GOPs, edit lists,
// co64, rotation, ...) and feeds damaged files to the demuxer.
//
//   clang -O2 -Wall -Wextra csrc/video_enc.c csrc/video_dec.c csrc/test_video_dec.c \
//     -o /tmp/test_video_dec -framework VideoToolbox -framework CoreMedia \
//     -framework CoreVideo -framework CoreFoundation -framework Accelerate \
//     -framework AudioToolbox
//   /tmp/test_video_dec          (run from the repo root, or set FF_DIR; TEST_VIDEO_PATH
//                                 replaces the optional real-world file)

#include "video_dec.h"
#include "video_enc.h"

// A second, renamed copy gives the damaged-file test access to the demuxer alone, so corrupt
// streams never reach the hardware decoder.
#define vdec_open inner_vdec_open
#define vdec_close inner_vdec_close
#define vdec_info inner_vdec_info
#define vdec_frame_at inner_vdec_frame_at
#define vdec_last_error inner_vdec_last_error
#include "video_dec.c"
#undef vdec_open
#undef vdec_close
#undef vdec_info
#undef vdec_frame_at
#undef vdec_last_error

#include <time.h>

enum { FPS = 30, FRAMES = 60 };
#define H264 "/tmp/test_video_dec_h264.mp4"
#define HEVC "/tmp/test_video_dec_hevc.mp4"
#define SMALL "/tmp/test_video_dec_small.mp4"
#define VARIANT "/tmp/test_video_dec_variant.mp4"

static int failures;
#define CHECK(cond, ...)                                       \
    do {                                                       \
        int ok_ = (cond);                                      \
        printf("%s  ", ok_ ? "ok  " : "FAIL");                 \
        printf(__VA_ARGS__);                                   \
        printf("\n");                                          \
        if (!ok_) failures++;                                  \
    } while (0)

static double now_ms(void) { return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e6; }

static uint64_t open_dec(const char *path) {
    return vdec_open((const uint8_t *)path, strlen(path));
}

static const char *last_error(uint64_t h) {
    static _Thread_local char s[257];
    s[vdec_last_error(h, (uint8_t *)s, 256)] = 0;
    return s;
}

static int ffmpeg(const char *args) {
    const char *dir = getenv("FF_DIR");
    if (!dir) dir = "examples/node_modules/@remotion/compositor-darwin-arm64";
    char cmd[2048];
    snprintf(cmd, sizeof cmd, "DYLD_LIBRARY_PATH='%s' '%s/ffmpeg' -v error -y %s", dir, dir, args);
    return system(cmd);
}

// ---------------------------------------------------------------- numbered frames

// A grid of 8 x 3 cells: primary and grey patches, then colours unique to the frame, then the
// frame number in binary. Between cells runs a gradient that moves with the frame.
static void cell_colour(int n, int col, int row, uint8_t c[3]) {
    static const uint8_t patch[8][3] = {{255, 255, 255}, {0, 0, 0},       {255, 0, 0},
                                        {0, 255, 0},     {0, 0, 255},     {128, 128, 128},
                                        {59, 130, 246},  {250, 204, 21}};
    if (row == 0) memcpy(c, patch[col], 3);
    else if (row == 2) memset(c, n >> col & 1 ? 255 : 0, 3);
    else
        for (int k = 0; k < 3; k++)
            c[k] = (uint8_t)(40 + (n * (37 + k * 24) + col * 53 * (k + 1)) % 176);
}

static void draw(uint8_t *f, int w, int h, int n) {
    for (int y = 0; y < h; y++) {
        const int row = y * 4 / h;
        if (y && row == (y - 1) * 4 / h) {  // same as the line above
            uint8_t *line = f + (size_t)y * (size_t)w * 4;
            memcpy(line, line - (size_t)w * 4, (size_t)w * 4);
            continue;
        }
        for (int x = 0; x < w; x++) {
            uint8_t *p = f + ((size_t)y * (size_t)w + (size_t)x) * 4;
            if (row < 3) {
                cell_colour(n, x * 8 / w, row, p);
            } else {
                p[0] = (uint8_t)(40 + (x * 128 / w + n) % 160);
                p[1] = (uint8_t)(200 - x * 128 / w);
                p[2] = (uint8_t)(60 + n);
            }
            p[3] = 255;
        }
    }
}

// Largest channel error near the centre of every cell of frame `n`, 255 if alpha is wrong.
// `turns` undoes a clockwise rotation of the w x h picture.
static int frame_error(const uint8_t *f, int w, int h, int n, int turns) {
    int worst = 0;
    const int r = h / 40;
    for (int row = 0; row < 3; row++)
        for (int col = 0; col < 8; col++) {
            uint8_t want[3];
            cell_colour(n, col, row, want);
            const int cx = (col * 2 + 1) * w / 16, cy = (row * 2 + 1) * h / 8;
            for (int y = cy - r; y < cy + r; y++)
                for (int x = cx - r; x < cx + r; x++) {
                    int ox = x, oy = y, stride = w;
                    if (turns == 1) ox = h - 1 - y, oy = x, stride = h;
                    if (turns == 2) ox = w - 1 - x, oy = h - 1 - y;
                    if (turns == 3) ox = y, oy = w - 1 - x, stride = h;
                    const uint8_t *p = f + ((size_t)oy * (size_t)stride + (size_t)ox) * 4;
                    if (p[3] != 255) return 255;
                    for (int k = 0; k < 3; k++) {
                        const int d = abs(p[k] - want[k]);
                        if (d > worst) worst = d;
                    }
                }
        }
    return worst;
}

// Every value of the smooth gradient in the bottom quarter.
static double gradient_error(const uint8_t *f, const uint8_t *want, int w, int h) {
    const size_t from = (size_t)w * (size_t)(h * 3 / 4 + 8) * 4, to = (size_t)w * (size_t)h * 4;
    double sum = 0;
    for (size_t i = from; i < to; i++) sum += abs(f[i] - want[i]);
    return sum / (double)(to - from);
}

static bool encode(const char *path, int w, int h, int frames, uint32_t codec, uint32_t bitrate,
                   bool holds) {
    const size_t size = (size_t)w * (size_t)h * 4;
    uint8_t *f = malloc(size);
    uint64_t e = venc_open_ex((const uint8_t *)path, strlen(path), (uint32_t)w, (uint32_t)h, FPS,
                              bitrate, codec, 0);
    int rc = !f || !e || (holds && venc_set_vfr_holds(e, 1));
    for (int i = 0; i < frames && !rc; i++) {
        draw(f, w, h, i);
        rc = venc_write_rgba(e, f, size) || (holds && venc_repeat_last(e, 2));
    }
    rc = venc_close(e) || rc;
    free(f);
    return rc == 0;
}

// ---------------------------------------------------------------- 1080p

static void test_codec(const char *path, const char *name, uint32_t codec) {
    enum { W = 1920, H = 1080 };
    printf("\n=== %s 1080p ===\n", name);
    CHECK(encode(path, W, H, FRAMES, codec, 20000000, false), "encode %d frames", FRAMES);
    const size_t size = (size_t)W * H * 4;
    uint8_t *f = malloc(size), *want = malloc(size);
    const double t0 = now_ms();
    uint64_t h = open_dec(path);
    const double opened = now_ms() - t0;
    CHECK(h != 0, "open in %.1f ms %s", opened, h ? "" : last_error(0));
    if (!h || !f || !want) goto done;

    uint32_t w = 0, hh = 0, num = 0, den = 0;
    uint64_t us = 0;
    CHECK(vdec_info(h, &w, &hh, &us, &num, &den) == 0 && w == W && hh == H && us == 2000000 &&
              num == 30 && den == 1,
          "info: %ux%u, %llu us, %u/%u fps", w, hh, (unsigned long long)us, num, den);

    int rc = 0, worst = 0;
    double ms = 0, gradient = 0;
    for (int i = 0; i < FRAMES && !rc; i++) {
        const double t = now_ms();
        rc = vdec_frame_at(h, (double)i / FPS, f, size);
        ms += now_ms() - t;
        const int d = frame_error(f, W, H, i, 0);
        if (d > worst) worst = d;
        draw(want, W, H, i);
        const double g = gradient_error(f, want, W, H);
        if (g > gradient) gradient = g;
    }
    CHECK(rc == 0 && worst <= 4, "%d sequential frames: max channel error %d %s", FRAMES, worst,
          rc ? last_error(h) : "");
    CHECK(gradient < 1.5, "gradients: mean error of the worst frame %.2f", gradient);

    // Throughput without the checks in between, which would hide work behind the read-ahead.
    vdec_close(h);
    h = open_dec(path);
    const double t1 = now_ms();
    for (int i = 0; i < FRAMES && !rc; i++) rc = vdec_frame_at(h, (double)i / FPS, f, size);
    ms = now_ms() - t1;
    CHECK(rc == 0, "sequential decode to RGBA: %.0f fps (%.2f ms per frame)", FRAMES * 1000 / ms,
          ms / FRAMES);

    static const struct {
        double frame;
        int want;
    } seeks[] = {{50, 50},     {5, 5},      {35, 35},   {35, 35},      {0, 0},   {59, 59},
                 {58, 58},     {12.4, 12},  {12.99, 13}, {13.95, 13},  {60, 59}, {1e9, 59},
                 {INFINITY, 59}, {-3, 0},   {31, 31},   {30, 30},      {29, 29}};
    for (size_t i = 0; i < sizeof seeks / sizeof *seeks; i++) {
        const double t = now_ms();
        rc = vdec_frame_at(h, seeks[i].frame / FPS, f, size);
        const double took = now_ms() - t;
        const int d = frame_error(f, W, H, seeks[i].want, 0);
        CHECK(rc == 0 && d <= 4, "seek to frame %g shows %d: max error %d (%.2f ms)",
              seeks[i].frame, seeks[i].want, d, took);
    }
    CHECK(vdec_frame_at(h, NAN, f, size) != 0 && *last_error(h), "NaN: %s", last_error(h));
    CHECK(vdec_frame_at(h, 0, f, size - 4) != 0 && *last_error(h), "short: %s", last_error(h));
    CHECK(vdec_frame_at(h, 0.5, f, size) == 0 && frame_error(f, W, H, 15, 0) <= 4,
          "still usable after errors");
done:
    vdec_close(h);
    free(f);
    free(want);
}

// ---------------------------------------------------------------- files from elsewhere

enum { SW = 640, SH = 360 };

// Opens `path` and visits its frames forwards, backwards, in strides and at random. Each must
// show the right source frame. `hold` is how many 1/30 s ticks a frame lasts.
static void check_all(const char *path, const char *what, int frames, int turns, int hold,
                      int tolerance) {
    const size_t size = (size_t)SW * SH * 4;
    uint8_t *f = malloc(size);
    uint64_t h = open_dec(path);
    if (!h || !f) {
        CHECK(false, "%s: %s", what, last_error(0));
        free(f);
        return;
    }
    uint32_t w = 0, hh = 0, num = 0, den = 0;
    uint64_t us = 0;
    vdec_info(h, &w, &hh, &us, &num, &den);
    const uint64_t want_us = (uint64_t)llround(frames * hold * 1e6 / FPS);
    const bool sizes = turns & 1 ? w == SH && hh == SW : w == SW && hh == SH;
    CHECK(sizes && us + 1000 > want_us && us < want_us + 1000 &&
              fabs((double)num / den * hold / FPS - 1) < 0.01,
          "%s: %ux%u, %llu us, %u/%u fps", what, w, hh, (unsigned long long)us, num, den);

    int bad = 0, worst = 0, visits = 0;
    uint32_t random = 1;
    for (int pass = 0; pass < 4; pass++)
        for (int i = 0; i < frames; i++) {
            int n = i;
            if (pass == 1) n = frames - 1 - i;
            if (pass == 2) n = i * 7 % frames;
            if (pass == 3) n = (int)((random = random * 1103515245 + 12345) >> 16) % frames;
            // Somewhere inside the frame's display interval.
            const double t = (n + (pass == 3 ? 0.9 : 0)) * hold / FPS;
            if (vdec_frame_at(h, t, f, size) != 0) {
                if (!bad++) printf("      frame %d: %s\n", n, last_error(h));
                continue;
            }
            const int d = frame_error(f, SW, SH, n, turns);
            if (d > worst) worst = d;
            if (d > tolerance && !bad++) printf("      frame %d is wrong by %d\n", n, d);
            visits++;
        }
    CHECK(bad == 0, "%s: %d visits in any order, max error %d", what, visits, worst);
    vdec_close(h);
    free(f);
}

static uint8_t *read_file(const char *path, size_t *n) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    *n = (size_t)ftell(f);
    rewind(f);
    uint8_t *p = malloc(*n * 2 + 4096);  // room for rewriting
    if (p && fread(p, 1, *n, f) != *n) *n = 0;
    fclose(f);
    return p;
}

static void write_file(const char *path, const uint8_t *p, size_t n) {
    FILE *f = fopen(path, "wb");
    if (!f) return;
    fwrite(p, 1, n, f);
    fclose(f);
}

static void wr32(uint8_t *p, uint32_t v) {
    for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (24 - i * 8));
}

// Copies the boxes in `in` to `out`, turning every stco into co64. Returns the new size.
static size_t widen_offsets(const uint8_t *in, size_t n, uint8_t *out) {
    size_t made = 0;
    Span s = {in, n}, body;
    uint32_t type;
    while (next_box(&s, &type, &body)) {
        uint8_t *b = out + made;
        size_t size;
        if (type == FOURCC("stco")) {
            const uint32_t count = rd32(body.p + 4);
            type = FOURCC("co64");
            memcpy(b + 8, body.p, 8);
            for (uint32_t i = 0; i < count; i++) {
                wr32(b + 16 + i * 8, 0);
                memcpy(b + 20 + i * 8, body.p + 8 + i * 4, 4);
            }
            size = 16 + (size_t)count * 8;
        } else if (type == FOURCC("moov") || type == FOURCC("trak") || type == FOURCC("mdia") ||
                   type == FOURCC("minf") || type == FOURCC("stbl")) {
            size = 8 + widen_offsets(body.p, body.n, b + 8);
        } else {
            memcpy(b + 8, body.p, body.n);
            size = 8 + body.n;
        }
        wr32(b, (uint32_t)size);
        wr32(b + 4, type);
        made += size;
    }
    return made;
}

static void test_variants(void) {
    printf("\n=== container and stream variants ===\n");
    CHECK(encode(SMALL, SW, SH, 90, 0, 8000000, false), "encode small source clip");
    check_all(SMALL, "own H.264", 90, 0, 1, 4);

    size_t n = 0;
    uint8_t *p = read_file(SMALL, &n), *q = p ? malloc(n * 2 + 4096) : NULL;
    if (p && q) {
        // 64-bit chunk offsets and a 64-bit mdat header, replacing `free` + 32-bit header.
        const uint8_t *mdat = memmem(p, n, "mdat", 4);
        const size_t at = (size_t)(mdat - p) - 12, moov = at + 8 + rd32(mdat - 4);
        memcpy(q, p, moov);
        wr32(q + at, 1);
        memcpy(q + at + 4, "mdat", 4);
        wr32(q + at + 8, 0);
        wr32(q + at + 12, (uint32_t)(moov - at));
        write_file(VARIANT, q, moov + widen_offsets(p + moov, n - moov, q + moov));
        check_all(VARIANT, "co64 and 64-bit mdat", 90, 0, 1, 4);

        // tkhd matrices for 90, 180 and 270 degrees clockwise.
        static const int m[4][4] = {{1, 0, 0, 1}, {0, 1, -1, 0}, {-1, 0, 0, -1}, {0, -1, 1, 0}};
        uint8_t *matrix = (uint8_t *)memmem(p, n, "tkhd", 4) + 4 + 40;
        for (int turns = 1; turns < 4; turns++) {
            char what[32];
            snprintf(what, sizeof what, "rotated by %d", turns * 90);
            for (int i = 0; i < 4; i++)
                wr32(matrix + (i / 2 * 12) + (i % 2 * 4), (uint32_t)(m[turns][i] * 65536));
            write_file(VARIANT, p, n);
            check_all(VARIANT, what, 90, turns, 1, 4);
        }
    }
    free(p);
    free(q);

    CHECK(encode(VARIANT, SW, SH, 40, 1, 8000000, true), "encode HEVC with VFR holds");
    check_all(VARIANT, "HEVC, VFR holds", 40, 0, 3, 4);

    if (ffmpeg("-i " SMALL " -c copy " VARIANT) != 0) {
        printf("skip  ffmpeg not available: no B-frame variants\n");
        return;
    }
#define COLOUR " -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 "
    static const struct {
        const char *what, *args;
    } made[] = {
        {"moov first", "-c copy -movflags +faststart"},
        {"x264 B-pyramid, edit list",
         "-c:v libx264 -crf 12 -bf 3 -x264-params b-pyramid=normal:keyint=24" COLOUR},
        {"x264 open GOP", "-c:v libx264 -crf 12 -bf 3 -x264-params "
                          "b-pyramid=normal:open-gop=1:keyint=20:scenecut=0" COLOUR},
        {"x264 signed ctts",
         "-c:v libx264 -crf 12 -bf 2 -movflags +negative_cts_offsets" COLOUR},
        {"x264 all intra, no stss", "-c:v libx264 -crf 12 -g 1" COLOUR},
        {"x264 full range", "-vf scale=out_range=pc -c:v libx264 -crf 12 -pix_fmt yuv420p "
                            "-color_range pc -colorspace bt709"},
        {"x264 BT.601", "-vf scale=in_color_matrix=bt709:out_color_matrix=smpte170m "
                        "-c:v libx264 -crf 12 -color_range tv -colorspace smpte170m"},
        {"x264 BT.709 without colr", "-c:v libx264 -crf 12 -movflags -write_colr" COLOUR},
        {"x265 BT.709 without colr", "-c:v libx265 -crf 12 -tag:v hvc1 -movflags -write_colr "
                                     "-x265-params log-level=error" COLOUR},
        {"x264 BT.2020", "-vf scale=in_color_matrix=bt709:out_color_matrix=bt2020 "
                         "-c:v libx264 -crf 12 -color_range tv -colorspace bt2020nc"},
        {"x264 at a 1 ms timescale", "-c:v libx264 -crf 12 -video_track_timescale 1000" COLOUR},
        {"x265 open GOP, hvc1", "-c:v libx265 -crf 12 -tag:v hvc1 -x265-params "
                                "log-level=error:keyint=24:bframes=4:open-gop=1" COLOUR},
        {"x265 10-bit, hev1", "-c:v libx265 -crf 12 -tag:v hev1 -pix_fmt yuv420p10le "
                              "-x265-params log-level=error" COLOUR},
    };
    for (size_t i = 0; i < sizeof made / sizeof *made; i++) {
        char args[512];
        snprintf(args, sizeof args, "-i %s %s %s", SMALL, made[i].args, VARIANT);
        if (ffmpeg(args) != 0) CHECK(false, "%s: ffmpeg failed", made[i].what);
        else check_all(VARIANT, made[i].what, 90, 0, 1, 7);  // two lossy generations
    }
    ffmpeg("-i " SMALL " -c copy -movflags frag_keyframe+empty_moov " VARIANT);
    CHECK(open_dec(VARIANT) == 0 && strstr(last_error(0), "fragmented"), "fragmented: %s",
          last_error(0));
    ffmpeg("-i " SMALL " -c:v libvpx-vp9 -frames:v 2 " VARIANT);
    CHECK(open_dec(VARIANT) == 0 && strstr(last_error(0), "vp09"), "VP9: %s", last_error(0));
}

// ---------------------------------------------------------------- threads

typedef struct {
    const char *path;
    int first, bad;
} Job;

static void *decode_job(void *ctx) {
    Job *j = ctx;
    const size_t size = (size_t)SW * SH * 4;
    uint8_t *f = malloc(size);
    uint64_t h = open_dec(j->path);
    if (!h || !f) j->bad = 1000;
    for (int i = j->first; h && f && i < 90; i += 4)
        if (vdec_frame_at(h, (double)i / FPS, f, size) != 0 || frame_error(f, SW, SH, i, 0) > 4)
            j->bad++;
    vdec_close(h);
    free(f);
    return NULL;
}

static void test_threads(void) {
    printf("\n=== threads ===\n");
    pthread_t t[4];
    Job jobs[4];
    int bad = 0;
    for (int i = 0; i < 4; i++) {
        jobs[i] = (Job){SMALL, i, 0};
        pthread_create(&t[i], NULL, decode_job, &jobs[i]);
    }
    for (int i = 0; i < 4; i++) {
        pthread_join(t[i], NULL);
        bad += jobs[i].bad;
    }
    CHECK(bad == 0, "4 threads, each decoding every 4th frame on its own handle");
}

// ---------------------------------------------------------------- damage

// Parses without creating a decoder session.
static bool parse_only(const char *path) {
    Decoder *d = calloc(1, sizeof *d);
    if (!d) return false;
    pthread_mutex_init(&d->lock, NULL);
    pthread_cond_init(&d->ready, NULL);
    struct stat sb = {0};
    d->fd = open(path, O_RDONLY);
    fstat(d->fd, &sb);
    d->file_size = (uint64_t)sb.st_size;
    uint8_t *bytes = NULL;
    Span moov;
    const bool ok = read_moov(d, &bytes, &moov) && load_movie(d, moov);
    if (ok) {
        // Whatever was accepted has to be safe to look up.
        uint32_t w, h, num, den;
        uint64_t us;
        inner_vdec_info((uint64_t)(uintptr_t)d, &w, &h, &us, &num, &den);
        for (int i = -1; i < 5; i++) seek_point(d, visible_sample(d, i));
    }
    free(bytes);
    destroy(d);
    return ok;
}

static void test_damage(void) {
    printf("\n=== bad files ===\n");
    CHECK(open_dec("/nonexistent.mp4") == 0 && *last_error(0), "missing: %s", last_error(0));
    CHECK(open_dec("/tmp") == 0 && *last_error(0), "directory: %s", last_error(0));
    CHECK(open_dec("csrc/video_dec.h") == 0 && *last_error(0), "text file: %s", last_error(0));
    CHECK(vdec_open(NULL, 0) == 0 && *last_error(0), "no path: %s", last_error(0));
    write_file(VARIANT, (const uint8_t *)"", 0);
    CHECK(open_dec(VARIANT) == 0 && *last_error(0), "empty: %s", last_error(0));
    uint32_t x;
    uint64_t y;
    uint8_t px[4];
    CHECK(vdec_info(0, &x, &x, &y, &x, &x) != 0 && vdec_frame_at(0, 0, px, 4) != 0,
          "null handle rejected");
    vdec_close(0);

    size_t n = 0;
    uint8_t *p = read_file(SMALL, &n);
    if (!p) return;
    int accepted = 0;
    for (int i = 1; i < 40; i++) {
        write_file(VARIANT, p, n * (size_t)i / 40);
        accepted += parse_only(VARIANT);
    }
    CHECK(accepted == 0, "39 truncated files rejected: %s", last_error(0));

    // Only the index matters here, so drop the payload from the search but keep the offsets.
    const uint8_t *moov = memmem(p, n, "moov", 4);
    const size_t from = (size_t)(moov - p);
    uint32_t random = 7;
    const int rounds = 3000;
    for (int i = 0; i < rounds; i++) {
        size_t at[4];
        uint8_t old[4];
        for (int k = 0; k < 4; k++) {
            random = random * 1664525 + 1013904223;
            // Favour the headers and small tables, which take up the first kilobyte.
            at[k] = from + (random >> 8) % (k < 3 && n - from > 1024 ? 1024 : n - from);
            old[k] = p[at[k]];
            p[at[k]] = (random & 3) ? (uint8_t)(random >> 3) : 0xFF;
        }
        write_file(VARIANT, p, n);
        accepted += parse_only(VARIANT);
        for (int k = 3; k >= 0; k--) p[at[k]] = old[k];
    }
    CHECK(true, "%d corrupted indexes survived, %d of them still usable", rounds, accepted);
    free(p);
}

static void test_real(void) {
    const char *path = getenv("TEST_VIDEO_PATH");
    if (!path) path = "out/HelloMotion-remotion.mp4";
    if (access(path, R_OK) != 0) {
        printf("\nskip  no real-world file at %s\n", path);
        return;
    }
    printf("\n=== %s ===\n", path);
    uint64_t h = open_dec(path);
    uint32_t w = 0, hh = 0, num = 0, den = 1;
    uint64_t us = 0;
    CHECK(h && vdec_info(h, &w, &hh, &us, &num, &den) == 0, "%ux%u, %llu us, %u/%u fps", w, hh,
          (unsigned long long)us, num, den);
    const size_t size = (size_t)w * hh * 4;
    uint8_t *f = malloc(size + 1);
    int frames = (int)llround((double)us / 1e6 * num / den), rc = !f;
    if (frames > 300) frames = 300;
    const double t = now_ms();
    for (int i = 0; i < frames && !rc; i++) rc = vdec_frame_at(h, (double)i * den / num, f, size);
    CHECK(h && rc == 0, "%d frames at %.0f fps %s", frames, frames * 1000 / (now_ms() - t),
          last_error(h));
    vdec_close(h);
    free(f);
}

int main(void) {
    test_codec(H264, "H.264", 0);
    test_codec(HEVC, "HEVC", 1);
    struct stat a = {0}, b = {0};
    stat(H264, &a);
    stat(HEVC, &b);
    printf("\nfile size at 20 Mbps: H.264 %lld bytes, HEVC %lld bytes\n", (long long)a.st_size,
           (long long)b.st_size);
    test_variants();
    test_threads();
    test_damage();
    test_real();
    remove(H264);
    remove(HEVC);
    remove(SMALL);
    remove(VARIANT);
    printf("\n%s (%d failures)\n", failures ? "FAILED" : "PASSED", failures);
    return failures != 0;
}
