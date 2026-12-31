// Standalone test for video_enc: encodes 150 animated + 150 held 1080p30 frames, then
// verifies the MP4 with ffprobe and compares decoded pixels against the source. Repeats the
// clip with an audio track, with VFR holds and as HEVC, then checks constant quality and audio
// mixing on small clips.
//
//   clang -O2 -Wall -Wextra csrc/video_enc.c csrc/test_video_enc.c -o /tmp/test_video_enc \
//     -framework VideoToolbox -framework CoreMedia -framework CoreVideo \
//     -framework CoreFoundation -framework Accelerate -framework AudioToolbox
//   /tmp/test_video_enc          (run from the repo root, or set FF_DIR; TEST_AUDIO_PATH
//                                 replaces the generated tone and is only ever read)

#include "video_enc.h"

// A second, renamed copy of the implementation gives the synthetic muxer test access to its
// static functions without adding test hooks to the library.
#define venc_open synth_venc_open
#define venc_open_ex synth_venc_open_ex
#define venc_add_audio_clip synth_venc_add_audio_clip
#define venc_write_rgba synth_venc_write_rgba
#define venc_repeat_last synth_venc_repeat_last
#define venc_close synth_venc_close
#define venc_attach_audio synth_venc_attach_audio
#define venc_set_vfr_holds synth_venc_set_vfr_holds
#define venc_last_error synth_venc_last_error
#include "video_enc.c"
#undef venc_open
#undef venc_open_ex
#undef venc_add_audio_clip
#undef venc_write_rgba
#undef venc_repeat_last
#undef venc_close
#undef venc_attach_audio
#undef venc_set_vfr_holds
#undef venc_last_error

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>

enum { W = 1920, H = 1080, FPS = 30, ANIM = 150, HOLD = 150 };
#define OUT "/tmp/test_video_enc.mp4"
#define OUT_AUDIO "/tmp/test_video_enc_audio.mp4"
#define OUT_VFR "/tmp/test_video_enc_vfr.mp4"
#define OUT_HEVC "/tmp/test_video_enc_hevc.mp4"
#define GENERATED_AUDIO "/tmp/test_video_enc_tone.wav"
#define FRAME_BYTES ((size_t)W * H * 4)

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

static const char *last_error(uint64_t h) {
    static char s[257];
    s[venc_last_error(h, (uint8_t *)s, 256)] = 0;
    return s;
}

static uint64_t open_path(const char *p, uint32_t w, uint32_t h, uint32_t fps) {
    return venc_open((const uint8_t *)p, strlen(p), w, h, fps, 8000000);
}

// ---------------------------------------------------------------- synthetic frames

static const uint8_t PATCH[8][3] = {{255, 255, 255}, {0, 0, 0},       {255, 0, 0},
                                    {0, 255, 0},     {0, 0, 255},     {128, 128, 128},
                                    {59, 130, 246},  {250, 204, 21}};

static void rect(uint8_t *f, int x, int y, int w, int h, const uint8_t c[3]) {
    for (int j = y; j < y + h; j++)
        for (int i = x; i < x + w; i++) {
            uint8_t *p = f + ((size_t)j * W + (size_t)i) * 4;
            p[0] = c[0], p[1] = c[1], p[2] = c[2], p[3] = 255;
        }
}

static void background(uint8_t *f, int y0, int y1) {
    for (int y = y0; y < y1; y++)
        for (int x = 0; x < W; x++) {
            uint8_t c[3] = {(uint8_t)(20 + x * 60 / W), (uint8_t)(30 + y * 60 / H), 80};
            rect(f, x, y, 1, 1, c);
        }
}

// Layout: colour patches on top, a moving box mid-frame, the frame number in binary below.
static void draw_static(uint8_t *f) {
    background(f, 0, H);
    for (int i = 0; i < 8; i++) rect(f, i * 240, 0, 240, 200, PATCH[i]);
}
static void draw_frame(uint8_t *f, int n) {
    background(f, 400, 600);
    rect(f, n * 11, 400, 200, 200, PATCH[7]);
    for (int b = 0; b < 8; b++) rect(f, b * 240, 880, 240, 200, PATCH[n >> b & 1 ? 0 : 1]);
}

// ---------------------------------------------------------------- verification

static const char *ff_dir(void) {
    const char *d = getenv("FF_DIR");
    return d ? d : "examples/node_modules/@remotion/compositor-darwin-arm64";
}

static size_t run(const char *tool, const char *args, void *out, size_t cap, int *status) {
    char cmd[2048];
    snprintf(cmd, sizeof cmd, "DYLD_LIBRARY_PATH='%s' '%s/%s' %s", ff_dir(), ff_dir(), tool, args);
    FILE *p = popen(cmd, "r");
    if (!p) {
        *status = -1;
        return 0;
    }
    size_t n = fread(out, 1, cap, p);
    *status = pclose(p);
    return n;
}

static int max_diff(const uint8_t *f, int x, int y, const uint8_t c[3]) {
    int worst = 0;
    for (int j = y - 20; j < y + 20; j++)
        for (int i = x - 20; i < x + 20; i++)
            for (int k = 0; k < 3; k++) {
                int d = abs(f[((size_t)j * W + (size_t)i) * 4 + (size_t)k] - c[k]);
                if (d > worst) worst = d;
            }
    return worst;
}

static void check_decoded(const char *path, uint8_t *px, int frame, int want_number) {
    char args[512];
    int st;
    snprintf(args, sizeof args,
             "-v error -xerror -ss %.6f -i %s -frames:v 1 "
             "-vf scale=in_color_matrix=bt709:in_range=tv:flags=accurate_rnd+full_chroma_int"
             " -pix_fmt rgba -c:v rawvideo -f image2pipe - 2>&1",
             frame ? (frame - 0.5) / FPS : 0.0, path);
    size_t n = run("ffmpeg", args, px, FRAME_BYTES, &st);
    CHECK(st == 0 && n == FRAME_BYTES, "frame %d decodes cleanly (%zu bytes)", frame, n);
    if (n != FRAME_BYTES) return;

    int worst = 0, number = 0;
    for (int i = 0; i < 8; i++) {
        int d = max_diff(px, i * 240 + 120, 100, PATCH[i]);
        if (d > worst) worst = d;
        number |= (px[((size_t)980 * W + (size_t)(i * 240 + 120)) * 4] > 128) << i;
    }
    CHECK(worst <= 4, "frame %d colour patches: max channel error %d", frame, worst);
    CHECK(number == want_number, "frame %d shows source frame %d (want %d)", frame, number,
          want_number);
    int d = max_diff(px, want_number * 11 + 100, 500, PATCH[7]);
    CHECK(d <= 6, "frame %d moving box in place: max channel error %d", frame, d);
}

// Remotion's trimmed ffmpeg has no null encoder, so discard raw frames instead.
static void check_full_decode(const char *path) {
    char args[512], out[4096];
    int st;
    // An output without streams is an error, so only ask for audio when the name promises it.
    snprintf(args, sizeof args,
             "-v warning -xerror -i %s -map 0:v -fps_mode passthrough -c:v rawvideo -f image2pipe -y /dev/null %s 2>&1",
             path, strstr(path, "audio") ? "-map 0:a -c:a pcm_s16le -f wav -y /dev/null" : "");
    size_t n = run("ffmpeg", args, out, sizeof out - 1, &st);
    out[n] = 0;
    CHECK(st == 0 && n == 0, "%s: full decode without errors or warnings %s", path, out);
}

// ---------------------------------------------------------------- audio + VFR holds

static int32_t attach(uint64_t h, const char *path, double offset) {
    return venc_attach_audio(h, (const uint8_t *)path, strlen(path), offset);
}

static const char *audio_src(void) {
    const char *p = getenv("TEST_AUDIO_PATH");
    return p ? p : GENERATED_AUDIO;
}

// The same 150 animated + 150 held frames as main, returning wall time in ms (0 = failed).
static double encode_clip(const char *path, uint8_t *f, bool vfr, const char *audio,
                          uint32_t codec) {
    double t0 = now_ms();
    uint64_t h = venc_open_ex((const uint8_t *)path, strlen(path), W, H, FPS, 8000000, codec, 0);
    if (!h) return 0;
    int rc = venc_set_vfr_holds(h, vfr);
    if (audio && !rc) rc = attach(h, audio, 0);
    for (int i = 0; i < ANIM && !rc; i++) {
        draw_frame(f, i);
        rc = venc_write_rgba(h, f, FRAME_BYTES);
    }
    if (!rc) rc = venc_repeat_last(h, HOLD);
    if (rc) printf("encode error: %s\n", last_error(h));
    int rc_close = venc_close(h);
    if (rc_close) printf("close error: %s\n", last_error(0));
    return rc || rc_close ? 0 : now_ms() - t0;
}

static size_t probe(const char *path, const char *what, char *out, size_t cap) {
    char args[512];
    int st;
    snprintf(args, sizeof args, "-v error %s %s 2>&1", what, path);
    size_t n = run("ffprobe", args, out, cap - 1, &st);
    out[n] = 0;
    CHECK(st == 0, "ffprobe %s", path);
    return n;
}

static void expect(const char *info, const char *const *want, size_t n) {
    for (size_t i = 0; i < n; i++)
        CHECK(strstr(info, want[i]) != NULL, "%.*s", (int)strlen(want[i]) - 1, want[i]);
}

static void test_audio(uint8_t *f) {
    printf("\n=== audio mux ===\n");
    double ms = encode_clip(OUT_AUDIO, f, false, audio_src(), 0);
    CHECK(ms > 0, "encode with audio (%.1f ms)", ms);
    char info[4096];
    probe(OUT_AUDIO,
          "-count_frames -show_entries stream=index,codec_name,codec_type,profile,sample_rate,"
          "channels,start_time,duration,bit_rate,nb_frames,nb_read_frames:format=duration "
          "-of default",
          info, sizeof info);
    printf("%s", info);
    static const char *const want[] = {"codec_name=h264\n", "codec_name=aac\n",
                                       "duration=10.000000\n", "nb_read_frames=300\n"};
    expect(info, want, sizeof want / sizeof *want);
    const char *aac = strstr(info, "codec_name=aac");
    CHECK(aac && strstr(aac, "start_time=0.000000\n") && strstr(aac, "duration=10.000000\n"),
          "audio stream spans exactly 0..10 s");
    check_full_decode(OUT_AUDIO);
    check_decoded(OUT_AUDIO, f, 75, 75);
}

typedef struct {
    int samples, keys;
    long long ticks, longest, key_gap;  // key_gap: longest stretch between keyframes
    bool contiguous;
} Timeline;

static Timeline timeline(const char *path) {
    static char csv[1 << 20];
    probe(path, "-select_streams v:0 -show_entries packet=pts,duration,flags -of csv=p=0", csv,
          sizeof csv);
    Timeline t = {.contiguous = true};
    long long last_key = 0;
    for (char *line = csv; *line;) {
        long long pts = -1, dur = -1;
        char flags[8] = "";
        sscanf(line, "%lld,%lld,%7s", &pts, &dur, flags);
        if (pts != t.ticks || dur <= 0) t.contiguous = false;
        if (flags[0] == 'K') {
            if (pts - last_key > t.key_gap) t.key_gap = pts - last_key;
            last_key = pts;
            t.keys++;
        }
        if (dur > t.longest) t.longest = dur;
        t.ticks += dur;
        t.samples++;
        char *nl = strchr(line, '\n');
        if (!nl) break;
        line = nl + 1;
    }
    if (t.ticks - last_key > t.key_gap) t.key_gap = t.ticks - last_key;
    return t;
}

static void test_vfr(uint8_t *f, double cfr_ms, long long cfr_bytes) {
    printf("\n=== VFR holds ===\n");
    double ms = encode_clip(OUT_VFR, f, true, NULL, 0);
    CHECK(ms > 0, "encode with VFR holds");
    char info[4096];
    probe(OUT_VFR,
          "-count_frames -show_entries stream=codec_name,r_frame_rate,avg_frame_rate,duration,"
          "nb_frames,nb_read_frames:format=duration -of default=nw=1",
          info, sizeof info);
    printf("%s", info);
    static const char *const want[] = {"codec_name=h264\n", "duration=10.000000\n",
                                       "nb_frames=152\n", "nb_read_frames=152\n"};
    expect(info, want, sizeof want / sizeof *want);
    Timeline t = timeline(OUT_VFR);
    CHECK(t.contiguous && t.samples == 152 && t.ticks == 300 * 512 && t.longest == 60 * 512,
          "stts: %d samples, %lld ticks, longest %lld", t.samples, t.ticks, t.longest);
    CHECK(t.key_gap <= 4 * FPS * 512, "%d keyframes, at most %.2f s apart", t.keys,
          (double)t.key_gap / 512 / FPS);
    check_full_decode(OUT_VFR);
    check_decoded(OUT_VFR, f, 75, 75);
    check_decoded(OUT_VFR, f, 149, 149);
    check_decoded(OUT_VFR, f, 209, 149);
    check_decoded(OUT_VFR, f, 240, 149);  // t = 8 s
    struct stat sb = {0};
    stat(OUT_VFR, &sb);
    printf("CFR %.1f ms, %lld bytes | VFR %.1f ms, %lld bytes\n", cfr_ms, cfr_bytes, ms,
           (long long)sb.st_size);
}

// Small clips made of many short and long holds, toggled on and off, plus audio.
static void test_vfr_patterns(void) {
    static const uint32_t holds[] = {0, 1, 59, 60, 61, 1, 1, 600, 3, 58, 1, 1, 119, 120, 121};
    static uint8_t px[320 * 180 * 4];
    const char *path = "/tmp/test_video_enc_audio_vfr.mp4";
    uint64_t h = open_path(path, 320, 180, FPS);
    int rc = !h || venc_set_vfr_holds(h, 1);
    long long frames = 0;
    for (size_t i = 0; i < sizeof holds / sizeof *holds && !rc; i++) {
        if (i == 3) rc = attach(h, audio_src(), 30);  // late attach catches up
        if (i == 5) rc = rc || venc_set_vfr_holds(h, 0);
        if (i == 7) rc = rc || venc_set_vfr_holds(h, 1);
        memset(px, (int)(i * 16), sizeof px);
        rc = rc || venc_write_rgba(h, px, sizeof px) || venc_repeat_last(h, holds[i] / 2) ||
             venc_repeat_last(h, holds[i] - holds[i] / 2);
        frames += 1 + holds[i];
    }
    rc = venc_close(h) || rc;
    CHECK(rc == 0, "mixed hold pattern encodes %s", last_error(0));
    Timeline t = timeline(path);
    CHECK(t.contiguous && t.ticks == frames * 512 && t.longest == 60 * 512,
          "%d samples cover exactly %lld frames", t.samples, frames);
    CHECK(t.key_gap <= 4 * FPS * 512, "%d keyframes, at most %.2f s apart", t.keys,
          (double)t.key_gap / 512 / FPS);
    check_full_decode(path);
    remove(path);
}

// Stereo 16-bit WAV of `seconds`: silence with a tone from `on` to `off`.
static void write_wave(const char *path, uint32_t rate, uint32_t seconds, double on, double off,
                       double hz, double amplitude) {
    const uint32_t n = rate * seconds, bytes = n * 4;
    uint32_t head[11] = {0x46464952, 36 + bytes, 0x45564157, 0x20746d66,     16, 2u << 16 | 1,
                         rate,       rate * 4,   16u << 16 | 4, 0x61746164, bytes};
    FILE *f = fopen(path, "wb");
    if (!f) return;
    fwrite(head, 4, 11, f);
    for (uint32_t i = 0; i < n; i++) {
        double t = (double)i / rate;
        int16_t v = t >= on && t < off ? (int16_t)(amplitude * sin(2 * M_PI * hz * t)) : 0;
        fwrite((int16_t[2]){v, v}, 2, 2, f);
    }
    fclose(f);
}

static void write_tone(const char *path, uint32_t rate, uint32_t seconds, double on, double off) {
    write_wave(path, rate, seconds, on, off, 1000, 16000);
}

// Decoded tone onset/offset must land where offset_sec puts them.
static void test_audio_sync(void) {
    printf("\n=== audio sync ===\n");
    static const struct {
        uint32_t src_rate, out_rate;
        double offset, on, off;  // off <= on: no tone expected
    } cases[] = {{44100, 44100, 0, 1, 1.5},      {44100, 44100, 0.5, 0.5, 1},
                 {48000, 48000, -0.7, 1.7, 2.2}, {96000, 48000, 0.25, 0.75, 1.25},
                 {22050, 44100, 0, 1, 1.5},      {44100, 44100, 9, 0, 0},
                 {48000, 48000, -20, 0, 0}};
    static uint8_t px[320 * 180 * 4], wav[4 << 20];
    const char *src = "/tmp/venc_tone.wav", *path = "/tmp/venc_audio_tone.mp4";
    for (size_t i = 0; i < sizeof cases / sizeof *cases; i++) {
        write_tone(src, cases[i].src_rate, 3, 1, 1.5);
        uint64_t h = open_path(path, 320, 180, 24);
        int rc = !h || attach(h, src, cases[i].offset) || venc_write_rgba(h, px, sizeof px) ||
                 venc_repeat_last(h, 100);  // 101 frames: outlasts the source, odd length
        if (!rc) rc = attach(h, src, 0) == 0;  // a second track is refused
        rc = venc_close(h) || rc;
        int st;
        char args[256];
        snprintf(args, sizeof args, "-v warning -i %s -c:a pcm_s16le -f wav -", path);
        size_t n = rc ? 0 : run("ffmpeg", args, wav, sizeof wav, &st);
        const uint8_t *d = n ? memmem(wav, n, "data", 4) : NULL;
        const int16_t *s = d ? (const int16_t *)(const void *)(d + 8) : NULL;
        const long len = d ? (long)(wav + n - (d + 8)) / 4 : 0;
        const long want_len = (101L * cases[i].out_rate + 23) / 24;
        long first = -1, last = -1;
        for (long k = 0; k < len; k++)
            if (abs(s[k * 2]) > 4000) {
                if (first < 0) first = k;
                last = k;
            }
        const double on = (double)first / cases[i].out_rate, off = (double)last / cases[i].out_rate;
        const bool placed = cases[i].off <= cases[i].on
                                ? first < 0
                                : fabs(on - cases[i].on) < 0.002 && fabs(off - cases[i].off) < 0.002;
        // ffmpeg decodes the last packet whole; players honour the exact stts/elst end.
        CHECK(!rc && placed && len >= want_len && len < want_len + 1024,
              "%u Hz offset %+.2f: tone %.4f..%.4f s, %ld samples for %ld", cases[i].src_rate,
              cases[i].offset, on, off, len, want_len);
    }
    remove(src);
    remove(path);
}

// ---------------------------------------------------------------- HEVC, quality, mixing

static void test_hevc(uint8_t *f, double h264_ms, long long h264_bytes) {
    printf("\n=== HEVC ===\n");
    const double ms = encode_clip(OUT_HEVC, f, false, NULL, 1);
    CHECK(ms > 0, "encode HEVC");
    char info[4096];
    probe(OUT_HEVC,
          "-count_frames -show_entries stream=codec_name,codec_tag_string,pix_fmt,color_range,"
          "color_space,color_transfer,color_primaries,avg_frame_rate,duration,nb_read_frames "
          "-of default=nw=1",
          info, sizeof info);
    printf("%s", info);
    static const char *const want[] = {
        "codec_name=hevc\n",      "codec_tag_string=hvc1\n", "pix_fmt=yuv420p\n",
        "color_range=tv\n",       "color_space=bt709\n",     "color_transfer=bt709\n",
        "color_primaries=bt709\n", "avg_frame_rate=30/1\n",  "duration=10.000000\n",
        "nb_read_frames=300\n"};
    expect(info, want, sizeof want / sizeof *want);
    check_full_decode(OUT_HEVC);
    check_decoded(OUT_HEVC, f, 0, 0);
    check_decoded(OUT_HEVC, f, 75, 75);
    check_decoded(OUT_HEVC, f, 299, ANIM - 1);
    struct stat sb = {0};
    stat(OUT_HEVC, &sb);
    printf("H.264 %.1f ms, %lld bytes | HEVC %.1f ms, %lld bytes\n", h264_ms, h264_bytes, ms,
           (long long)sb.st_size);
}

// Size of a textured 640x360 clip, or 0 on failure. Deliberately small and never near quality
// 1: that mode has no bitrate ceiling.
static long long encode_quality(uint32_t codec, float quality, uint32_t bitrate) {
    enum { QW = 640, QH = 360 };
    static uint8_t px[QW * QH * 4];
    const char *path = "/tmp/test_video_enc_quality.mp4";
    uint64_t h = venc_open_ex((const uint8_t *)path, strlen(path), QW, QH, FPS, bitrate, codec,
                              quality);
    int rc = !h;
    for (int i = 0; i < 60 && !rc; i++) {
        for (int y = 0; y < QH; y++)
            for (int x = 0; x < QW; x++) {
                uint8_t *p = px + (y * QW + x) * 4;
                p[0] = (uint8_t)(128 + 60 * sin((x + i * 3) * 0.21));
                p[1] = (uint8_t)(128 + 60 * sin((y - i * 2) * 0.17));
                p[2] = (uint8_t)((x * y + i * 5) & 127);
                p[3] = 255;
            }
        rc = venc_write_rgba(h, px, sizeof px);
    }
    rc = venc_close(h) || rc;
    CHECK(rc == 0, "%s quality %.2f bitrate %u encodes %s", codec ? "HEVC" : "H.264",
          (double)quality, bitrate, rc ? last_error(0) : "");
    if (rc) return 0;
    check_full_decode(path);
    struct stat sb = {0};
    stat(path, &sb);
    remove(path);
    return sb.st_size;
}

static void test_quality(void) {
    printf("\n=== constant quality ===\n");
    for (uint32_t codec = 0; codec < 2; codec++) {
        const long long low = encode_quality(codec, 0.45f, 0);
        const long long high = encode_quality(codec, 0.75f, 0);
        CHECK(low > 0 && low * 3 < high * 2, "%s: quality 0.45 is %lld bytes, 0.75 is %lld",
              codec ? "HEVC" : "H.264", low, high);
    }
    CHECK(encode_quality(0, 0.6f, 4000000) > 0, "quality and bitrate combine");

    const char *p = "/tmp/venc_err.mp4";
    static const struct {
        uint32_t bitrate, codec;
        float quality;
        const char *why;
    } bad[] = {{0, 0, -0.1f, "quality"}, {0, 0, 1.01f, "quality"},  {0, 1, NAN, "quality"},
               {0, 0, 0.005f, "quality"}, {0, 2, 0, "codec"},       {100000001u, 1, 0, "bitrate"},
               {100000001u, 1, 0.5f, "bitrate"}};
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++)
        CHECK(venc_open_ex((const uint8_t *)p, strlen(p), 640, 360, FPS, bad[i].bitrate,
                           bad[i].codec, bad[i].quality) == 0 &&
                  strstr(last_error(0), bad[i].why),
              "rejected: %s", last_error(0));
}

static int32_t add_clip(uint64_t h, const char *path, double start, double trim, double duration,
                        float volume) {
    return venc_add_audio_clip(h, (const uint8_t *)path, strlen(path), start, trim, duration,
                               volume);
}

// Opens a small clip of `seconds`, to be finished by close_and_decode.
static uint64_t open_still(const char *path, uint32_t seconds) {
    static uint8_t px[320 * 180 * 4];
    uint64_t h = open_path(path, 320, 180, FPS);
    if (h && (venc_write_rgba(h, px, sizeof px) || venc_repeat_last(h, seconds * FPS - 1))) {
        venc_close(h);
        h = 0;
    }
    return h;
}

// Closes `h` and decodes its soundtrack to interleaved 16-bit PCM. Returns values per channel.
static long close_and_decode(uint64_t h, const char *path, int channels, const int16_t **pcm) {
    static uint8_t wav[4 << 20];
    char args[256];
    int st = -1;
    const int rc = venc_close(h);
    snprintf(args, sizeof args, "-v warning -xerror -i %s -c:a pcm_s16le -f wav -", path);
    const size_t n = rc ? 0 : run("ffmpeg", args, wav, sizeof wav, &st);
    const uint8_t *d = n ? memmem(wav, n, "data", 4) : NULL;
    CHECK(rc == 0 && st == 0 && d, "mix encodes and decodes %s", rc ? last_error(0) : "");
    if (!d) return 0;
    *pcm = (const int16_t *)(const void *)(d + 8);
    return (long)(wav + n - (d + 8)) / 2 / channels;
}

// Amplitude (full scale = 1) of one frequency between two times, left channel of stereo 44.1k.
static double amplitude(const int16_t *s, double from, double to, double hz) {
    const long a = lround(from * 44100), b = lround(to * 44100);
    double re = 0, im = 0;
    for (long i = a; i < b; i++) {
        const double w = 2 * M_PI * hz * (double)i / 44100;
        re += s[i * 2] * cos(w);
        im += s[i * 2] * sin(w);
    }
    return 2 * hypot(re, im) / (double)(b - a) / 32768;
}

static void test_mix(void) {
    printf("\n=== audio mixing ===\n");
    const char *a = "/tmp/venc_mix_a.wav", *b = "/tmp/venc_mix_b.wav",
               *path = "/tmp/venc_audio_mix.mp4", *clip = "/tmp/venc_audio_clip.mp4";
    const int16_t *s = NULL;
    write_wave(a, 44100, 3, 0, 3, 440, 16384);
    write_wave(b, 48000, 3, 0, 3, 880, 16384);  // resampled to join a 44.1 kHz mix
    uint64_t h = open_still(path, 5);
    CHECK(h && add_clip(h, b, 1.5, 0, 0, 0.5f) == 0 && add_clip(h, a, 0, 0, 0, 1) == 0,
          "schedule 440 Hz at 0..3 s and 880 Hz at 1.5..4.5 s, half volume");
    long len = close_and_decode(h, path, 2, &s);
    CHECK(len >= 5 * 44100 && len < 5 * 44100 + 1024, "mix lasts 5 s (%ld frames)", len);
    static const struct {
        double from, to, low, high;
    } want[] = {{0.005, 0.03, 0.5, 0},     {0.1, 1.4, 0.5, 0},       {1.47, 1.495, 0.5, 0},
                {1.505, 1.53, 0.5, 0.25},  {1.6, 2.9, 0.5, 0.25},    {2.97, 2.995, 0.5, 0.25},
                {3.005, 3.03, 0, 0.25},    {3.1, 4.4, 0, 0.25},      {4.47, 4.495, 0, 0.25},
                {4.51, 4.535, 0, 0}};
    for (size_t i = 0; len && i < sizeof want / sizeof *want; i++) {
        const double lo = amplitude(s, want[i].from, want[i].to, 440),
                     hi = amplitude(s, want[i].from, want[i].to, 880);
        CHECK(fabs(lo - want[i].low) < 0.02 && fabs(hi - want[i].high) < 0.02,
              "%.3f..%.3f s: 440 Hz %.3f (want %.2f), 880 Hz %.3f (want %.2f)", want[i].from,
              want[i].to, lo, want[i].low, hi, want[i].high);
    }
    check_full_decode(path);

    // The sound of an MP4, trimmed on both sides: its tone at 1..1.5 s lands at 0.8..1.0 s.
    write_tone(a, 44100, 3, 1, 1.5);
    h = open_still(clip, 3);
    CHECK(h && attach(h, a, 0) == 0 && venc_close(h) == 0, "make an MP4 with sound");
    h = open_still(path, 2);
    CHECK(h && add_clip(h, clip, 0.3, 0.5, 0.7, 1) == 0 && add_clip(h, a, 0, 9, 0, 1) == 0 &&
              add_clip(h, a, 99, 0, 0, 1) == 0 && add_clip(h, a, 0, 0, 0, 0) == 0,
          "mix it with clips that are past their end, past the video, and muted");
    len = close_and_decode(h, path, 2, &s);
    long first = -1, last = -1;
    for (long i = 0; i < len; i++)
        if (abs(s[i * 2]) > 4000) {
            if (first < 0) first = i;
            last = i;
        }
    CHECK(fabs((double)first / 44100 - 0.8) < 0.002 && fabs((double)last / 44100 - 1) < 0.002,
          "MP4 sound at %.4f..%.4f s", (double)first / 44100, (double)last / 44100);

    // Twice full scale: the limiter must keep a pure tone instead of clipping it square.
    write_wave(a, 44100, 3, 0, 3, 440, 32000);
    h = open_still(path, 3);
    CHECK(h && add_clip(h, a, 0, 0, 0, 1) == 0 && add_clip(h, a, 0, 0, 1.5, 1) == 0,
          "two full-scale clips at once");
    len = close_and_decode(h, path, 2, &s);
    if (len) {
        const double loud = amplitude(s, 0.5, 1.4, 440), third = amplitude(s, 0.5, 1.4, 1320),
                     after = amplitude(s, 2.5, 2.9, 440);
        CHECK(loud > 0.93 && loud < 1.03 && third < 0.03,
              "limited to %.3f with %.3f third harmonic (clipping gives about 0.2)", loud, third);
        CHECK(fabs(after - 32000.0 / 32768) < 0.02, "full level %.3f after the overlap", after);
    }

    h = open_still(path, 1);
    CHECK(h && add_clip(h, OUT, 0, 0, 0, 1) == VENC_NO_AUDIO_TRACK, "silent MP4: %s",
          last_error(h));
    CHECK(add_clip(h, a, -1, 0, 0, 1) < 0 && add_clip(h, a, 0, NAN, 0, 1) < 0 &&
              add_clip(h, a, 0, 0, NAN, 1) < 0 && add_clip(h, a, 0, 0, 0, -1) < 0 &&
              add_clip(h, a, 0, 0, 0, NAN) < 0 && add_clip(h, "/nonexistent.mp3", 0, 0, 0, 1) < 0,
          "invalid clips are rejected: %s", last_error(h));
    CHECK(venc_close(h) == 0, "the encoder survives rejected clips");
    h = open_still(path, 1);
    CHECK(h && add_clip(h, a, 0, 0, 0, 1) == 0 && remove(a) == 0 && venc_close(h) != 0 &&
              strstr(last_error(0), a),
          "a source that vanishes fails the close: %s", last_error(0));
    remove(b);
    remove(clip);
    remove(path);
}

// ---------------------------------------------------------------- synthetic muxer test

static uint64_t rd(const uint8_t *p, int n) {
    uint64_t v = 0;
    while (n--) v = v << 8 | *p++;
    return v;
}

// Muxes 7 samples of `sample_bytes` (2 per chunk) whose payload is never written, entirely in
// memory. No VideoToolbox involved.
static void test_mux(uint32_t sample_bytes, bool want_co64) {
    static const uint8_t sps[] = {0x67, 0x64, 0x00, 0x0a, 0xac, 0x72, 0x84, 0x44, 0x26,
                                  0x84, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03,
                                  0x00, 0xca, 0x3c, 0x48, 0x96, 0x11, 0x80};
    static const uint8_t pps[] = {0x68, 0xe8, 0x43, 0x8f, 0x13, 0x21, 0x30};
    const uint8_t *const sets[] = {sps, pps};
    const size_t lens[] = {sizeof sps, sizeof pps};
    static uint8_t mem[8192];
    memset(mem, 0, sizeof mem);

    Encoder e = {.width = 640, .height = 360, .fps = 2};
    pthread_mutex_init(&e.lock, NULL);
    e.file = fmemopen(mem, sizeof mem, "wb+");
    OSStatus st = CMVideoFormatDescriptionCreateFromH264ParameterSets(NULL, 2, sets, lens, 4,
                                                                     &e.format);
    bool ok = e.file && st == noErr && write_file_head(&e) && push(&e.syncs, 1);
    for (int i = 0; ok && i < 7; i++) ok = push(&e.sizes, sample_bytes);
    e.mdat_bytes = 7ull * sample_bytes;
    if (ok) write_file_tail(&e);
    ok = ok && !atomic_load(&e.failed) && fflush(e.file) == 0;
    CHECK(ok, "synthetic mux of %llu payload bytes %s", (unsigned long long)e.mdat_bytes, e.err);

    if (ok) {
        const uint8_t *m = mem + e.mdat_start;
        const uint64_t end = e.mdat_start + 16 + e.mdat_bytes;
        const bool wide_mdat = rd(m, 4) == 1;
        const uint64_t got_end = wide_mdat ? e.mdat_start + rd(m + 8, 8)
                                           : e.mdat_start + 8 + rd(m + 8, 4);
        CHECK(memcmp(m + (wide_mdat ? 4 : 12), "mdat", 4) == 0 && wide_mdat == want_co64 &&
                  got_end == end && (wide_mdat || (rd(m, 4) == 8 && !memcmp(m + 4, "free", 4))),
              "%s mdat header spans the payload", wide_mdat ? "64-bit" : "32-bit");

        const int w = want_co64 ? 8 : 4;
        const uint8_t *t = memmem(mem, sizeof mem, want_co64 ? "co64" : "stco", 4);
        bool good = t && !memmem(mem, sizeof mem, want_co64 ? "stco" : "co64", 4) &&
                    rd(t - 4, 4) == 16u + 4u * (unsigned)w && rd(t + 8, 4) == 4;
        for (int c = 0; good && c < 4; c++)
            good = rd(t + 12 + c * w, w) == e.mdat_start + 16 + 2ull * (unsigned)c * sample_bytes;
        CHECK(good, "%s chunk offsets correct", want_co64 ? "co64" : "stco");
    }
    if (e.file) fclose(e.file);
    if (e.format) CFRelease(e.format);
    free(e.sizes.v);
    free(e.syncs.v);
    pthread_mutex_destroy(&e.lock);
}

static void test_errors(void) {
    CHECK(open_path("/nonexistent-dir/x.mp4", W, H, FPS) == 0 && *last_error(0),
          "bad path rejected: %s", last_error(0));
    CHECK(open_path("/tmp/venc_err.mp4", 101, 100, FPS) == 0 && *last_error(0),
          "odd size rejected: %s", last_error(0));
    CHECK(open_path("/tmp/venc_err.mp4", 100, 100, 0) == 0 && *last_error(0),
          "zero fps rejected: %s", last_error(0));
    // One bit over the cap: harmless even if the guard ever regressed. Do NOT test with
    // larger values; extreme bitrates kernel-panic the machine.
    const char *p = "/tmp/venc_err.mp4";
    CHECK(venc_open((const uint8_t *)p, strlen(p), 640, 360, FPS, 100000001u) == 0 &&
              strstr(last_error(0), "bitrate"),
          "bitrate over 100 Mbps rejected: %s", last_error(0));
    uint64_t h = venc_open((const uint8_t *)p, strlen(p), 640, 360, FPS, 0);
    CHECK(h != 0, "open 640x360 with default bitrate");
    if (!h) return;
    uint8_t tiny[4] = {0};
    CHECK(venc_repeat_last(h, 1) != 0 && *last_error(h), "repeat without frame: %s", last_error(h));
    CHECK(venc_write_rgba(h, tiny, 4) != 0 && *last_error(h), "short frame: %s", last_error(h));
    CHECK(attach(h, "/nonexistent.mp3", 0) != 0 && *last_error(h), "missing audio: %s",
          last_error(h));
    CHECK(attach(h, "csrc/video_enc.h", 0) != 0 && *last_error(h), "not audio: %s",
          last_error(h));
    CHECK(attach(h, "/nonexistent.mp3", NAN) != 0 && strstr(last_error(h), "offset"),
          "NaN offset: %s", last_error(h));
    CHECK(venc_attach_audio(0, (const uint8_t *)p, 1, 0) != 0 && venc_set_vfr_holds(0, 1) != 0,
          "null handle rejected");
    CHECK(venc_close(h) != 0 && *last_error(0), "close with no frames: %s", last_error(0));
    CHECK(venc_close(0) == 0, "close(0) is a no-op");
    remove("/tmp/venc_err.mp4");
}

int main(void) {
    uint8_t *f = malloc(FRAME_BYTES);
    if (!f) return 1;
    draw_static(f);

    double t0 = now_ms(), draw = 0;
    uint64_t h = open_path(OUT, W, H, FPS);
    if (!h) {
        printf("FAIL  venc_open: %s\n", last_error(0));
        return 1;
    }
    double t_open = now_ms();
    int rc = 0;
    for (int i = 0; i < ANIM && !rc; i++) {
        double t = now_ms();
        draw_frame(f, i);
        draw += now_ms() - t;
        rc = venc_write_rgba(h, f, FRAME_BYTES);
    }
    double t_anim = now_ms();
    if (!rc) rc = venc_repeat_last(h, HOLD);
    if (rc) printf("encode error: %s\n", last_error(h));
    double t_hold = now_ms();
    int rc_close = venc_close(h);
    double t1 = now_ms();
    CHECK(rc == 0 && rc_close == 0, "encode + close %s", rc_close ? last_error(0) : "");

    struct stat sb = {0};
    stat(OUT, &sb);
    printf("\nopen %.1f ms | write_rgba x%d %.1f ms (incl. %.1f ms drawing) | repeat_last(%d) "
           "%.1f ms | close %.1f ms\n",
           t_open - t0, ANIM, t_anim - t_open, draw, HOLD, t_hold - t_anim, t1 - t_hold);
    const double cfr_ms = t1 - t0;
    const long long cfr_bytes = sb.st_size;
    printf("total %.1f ms = %.0f fps, file %lld bytes\n\n", t1 - t0,
           (ANIM + HOLD) * 1000.0 / (t1 - t0), (long long)sb.st_size);

    char info[4096];
    int st;
    size_t n = run("ffprobe",
                   "-v error -count_frames -select_streams v:0 -show_entries "
                   "stream=codec_name,profile,width,height,pix_fmt,color_range,color_space,"
                   "color_transfer,color_primaries,r_frame_rate,avg_frame_rate,duration,"
                   "nb_frames,nb_read_frames,bit_rate -of default=nw=1 " OUT " 2>&1",
                   info, sizeof info - 1, &st);
    info[n] = 0;
    printf("--- ffprobe ---\n%s---------------\n", info);
    // This ffprobe prints profiles numerically: 100 is High.
    static const char *const want[] = {
        "codec_name=h264\n",      "profile=100\n",          "width=1920\n",
        "height=1080\n",          "pix_fmt=yuv420p\n",      "color_range=tv\n",
        "color_space=bt709\n",    "color_transfer=bt709\n", "color_primaries=bt709\n",
        "r_frame_rate=30/1\n",    "avg_frame_rate=30/1\n",  "duration=10.000000\n",
        "nb_frames=300\n",        "nb_read_frames=300\n"};
    CHECK(st == 0, "ffprobe exit status");
    for (size_t i = 0; i < sizeof want / sizeof *want; i++)
        CHECK(strstr(info, want[i]) != NULL, "%.*s", (int)strlen(want[i]) - 1, want[i]);

    // Remotion's trimmed ffmpeg has no null encoder, so discard raw frames instead.
    check_full_decode(OUT);

    check_decoded(OUT, f, 0, 0);
    check_decoded(OUT, f, 75, 75);
    check_decoded(OUT, f, 200, ANIM - 1);
    check_decoded(OUT, f, 299, ANIM - 1);

    // Longer than the 30 s that test_vfr_patterns skips.
    write_tone(GENERATED_AUDIO, 44100, 45, 0, 45);
    test_audio(f);
    test_vfr(f, cfr_ms, cfr_bytes);
    test_hevc(f, cfr_ms, cfr_bytes);
    free(f);
    test_quality();
    test_mix();
    test_audio_sync();
    test_vfr_patterns();
    remove(GENERATED_AUDIO);

    test_mux(1000, false);
    test_mux(1000000000, true);  // 7 GB: past the 32-bit limit
    test_errors();
    printf("\n%s (%d failures)\n", failures ? "FAILED" : "PASSED", failures);
    return failures != 0;
}
