// Standalone checks for mc_bridge.c against a project: the fixture, or any other bundle whose
// scenes are 1920x1080 at 30 fps.
//
//   bun js/mc/bundle.mjs js/fixtures/mc/project.ts /tmp/hgb_mc_fixture.bundle.js
//   clang -O2 -Icsrc csrc/test_mc_bridge.c csrc/mc_bridge.c vendor/quickjs/*.c \
//     -framework CoreText -framework CoreGraphics -framework CoreFoundation -framework ImageIO -o /tmp/test_mc_bridge
//   /tmp/test_mc_bridge [bundle.js]                     every frame of every scene
//   /tmp/test_mc_bridge - media                         images, videos, custom fonts and audio clips (needs bun)
//   leaks --atExit -- /tmp/test_mc_bridge /tmp/hgb_mc_fixture.bundle.js short
//   /tmp/test_mc_bridge /tmp/hgb_mc_fixture.bundle.js dump <comp> <frame>
#include "mc_bridge.h"

#include <math.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

enum { MAX_COMPS = 64, OUT_CAP = 16 << 20, TAGS = 18 };

// Highest font family that may appear in a frame.
static int max_family = 2;

typedef struct {
    char id[128];
    char audio[1024];
    int width, height, fps, frames;
} Comp;

static int failures = 0;

#define CHECK(condition, ...)                                 \
    do {                                                      \
        if (!(condition)) {                                   \
            failures++;                                       \
            printf("FAIL %s:%d: ", __FILE__, __LINE__);       \
            printf(__VA_ARGS__);                              \
            printf("\n");                                     \
        }                                                     \
    } while (0)

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec * 1e3 + (double)t.tv_nsec / 1e6;
}

static uint8_t *read_file(const char *path, size_t *len) {
    FILE *file = fopen(path, "rb");
    if (!file) return NULL;
    fseek(file, 0, SEEK_END);
    *len = (size_t)ftell(file);
    rewind(file);
    uint8_t *data = malloc(*len + 1);
    if (fread(data, 1, *len, file) != *len) *len = 0;
    data[*len] = 0;
    fclose(file);
    return data;
}

static const char *last_error(uint64_t h) {
    static _Thread_local char message[2048];
    int64_t n = mc_last_error(h, (uint8_t *)message, sizeof message - 1);
    message[n > 0 ? n : 0] = 0;
    return message;
}

// ---- Fonts -----------------------------------------------------------------

static const struct {
    uint8_t family;
    uint16_t weight;
    uint8_t italic;
    const char *path;
} FONTS[] = {
    {0, 400, 0, "examples/public/fonts/Inter_400Regular.ttf"},
    {0, 600, 0, "examples/public/fonts/Inter_600SemiBold.ttf"},
    {0, 800, 0, "examples/public/fonts/Inter_800ExtraBold.ttf"},
    {1, 400, 0, "Regular"}, // the monospace ones are looked up by mono_path()
    {1, 500, 0, "Medium"},
    {1, 600, 0, "SemiBold"},
    {1, 700, 0, "Bold"},
    {2, 400, 0, "/System/Library/Fonts/Supplemental/STIXTwoText.ttf"},
    {2, 400, 1, "/System/Library/Fonts/Supplemental/STIXTwoText-Italic.ttf"},
};

// JetBrains Mono from the user's or the system's font folder, or else Courier New.
static const char *mono_path(const char *style, uint16_t weight, char *buf, size_t cap) {
    const char *home = getenv("HOME");
    snprintf(buf, cap, "%s/Library/Fonts/JetBrainsMonoNLNerdFont-%s.ttf", home ? home : "", style);
    if (access(buf, R_OK) == 0) return buf;
    snprintf(buf, cap, "/Library/Fonts/JetBrainsMonoNLNerdFont-%s.ttf", style);
    if (access(buf, R_OK) == 0) return buf;
    return weight < 600 ? "/System/Library/Fonts/Supplemental/Courier New.ttf"
                        : "/System/Library/Fonts/Supplemental/Courier New Bold.ttf";
}

static uint64_t open_bundle(const uint8_t *code, size_t code_len) {
    uint64_t h = mc_new();
    CHECK(h != 0, "mc_new");
    for (size_t i = 0; i < sizeof FONTS / sizeof *FONTS; i++) {
        size_t len = 0;
        char buf[1024];
        const char *path = FONTS[i].path;
        if (FONTS[i].family == 1) path = mono_path(path, FONTS[i].weight, buf, sizeof buf);
        uint8_t *data = read_file(path, &len);
        CHECK(data != NULL, "cannot read %s (run from the package root)", path);
        CHECK(mc_register_font(h, FONTS[i].family, FONTS[i].weight, FONTS[i].italic, data, len) == 0, "%s: %s",
              path, last_error(h));
        free(data); // the bridge must have its own copy
    }
    CHECK(mc_load_bundle(h, code, code_len) == 0, "mc_load_bundle: %s", last_error(h));
    return h;
}

// ---- DLR1 validation -------------------------------------------------------

typedef struct {
    const uint8_t *p, *end;
    const char *problem;
} Reader;

static const char *const NAMES[TAGS] = {"?",          "PushLayer", "PopLayer",     "BoxShadow",          "FillRect",
                                      "FillLinear", "StrokeRect", "TextRunEx",   "FillRadialGradient", "FillCircle",
                                      "StrokeCircle", "PathCmd",  "PushClipRect", "PopClip",           "PushBlur",
                                      "PopBlur",      "DrawImage", "DrawVideo"};

static uint32_t take(Reader *r, int size) {
    if (r->end - r->p < size) {
        r->problem = "truncated";
        r->p = r->end;
        return 0;
    }
    uint32_t v = 0;
    for (int i = 0; i < size; i++) v |= (uint32_t)r->p[i] << (8 * i);
    r->p += size;
    return v;
}

static float take_f32(Reader *r) {
    uint32_t bits = take(r, 4);
    float f;
    memcpy(&f, &bits, 4);
    if (!isfinite(f)) r->problem = "number is not finite";
    if (bits == 0x80000000u) r->problem = "negative zero";
    return f;
}

static double take_f64(Reader *r) {
    uint64_t low = take(r, 4), bits = low | (uint64_t)take(r, 4) << 32;
    double d;
    memcpy(&d, &bits, 8);
    if (!isfinite(d)) r->problem = "number is not finite";
    if (bits == (uint64_t)1 << 63) r->problem = "negative zero";
    return d;
}

static bool valid_utf8(const uint8_t *s, size_t n) {
    for (size_t i = 0; i < n;) {
        int extra = s[i] < 0x80 ? 0 : (s[i] & 0xE0) == 0xC0 ? 1 : (s[i] & 0xF0) == 0xE0 ? 2 : (s[i] & 0xF8) == 0xF0 ? 3 : -1;
        if (extra < 0 || i + (size_t)extra >= n + (extra == 0)) return false;
        if (s[i] == 0xED && s[i + 1] >= 0xA0) return false;
        for (int k = 1; k <= extra; k++) {
            if ((s[i + (size_t)k] & 0xC0) != 0x80) return false;
        }
        i += (size_t)extra + 1;
    }
    return true;
}

// Decodes a whole frame. Returns NULL when it is valid. Fields are read in the
// order of the contract: f = f32, d = f64, b = u8, h = u16, c = u32 color, u = u32.
static const char *validate(const uint8_t *data, size_t len, const Comp *comp, uint64_t counts[TAGS], bool dump) {
    static const char *const FIELDS[TAGS] = {
        [1] = "fbffffffff", [2] = "", [3] = "fffffffffc", [4] = "fffffc", [5] = "ffffffb", [6] = "ffffffc",
        [7] = "ffffbbhccfbfffcu", [8] = "fffffbffffffb", [9] = "ffffffbcfffc", [10] = "ffffffbbfcfffcb",
        [11] = "bbbbccfffffcu", [12] = "fffff", [13] = "", [14] = "f", [15] = "",
        [16] = "fffffbbfu", [17] = "fffffbbfdu",
    };
    Reader r = {data, data + len, NULL};
    if (len < 20 || memcmp(data, "DLR1", 4) != 0) return "bad magic";
    r.p += 4;
    if (take(&r, 2) != 1) return "bad version";
    if (take(&r, 2) != 0) return "bad flags";
    if ((int)take(&r, 4) != comp->width || (int)take(&r, 4) != comp->height) return "bad size";
    uint32_t count = take(&r, 4);
    uint8_t stack[256];
    int depth = 0;
    for (uint32_t i = 0; i < count; i++) {
        uint32_t tag = take(&r, 1);
        if (tag < 1 || tag >= TAGS) return "unknown tag";
        counts[tag]++;
        double v[16];
        const char *types = FIELDS[tag];
        int n = 0;
        if (dump) printf("%*s%s", 2 * depth, "", NAMES[tag]);
        for (; types[n]; n++) {
            char type = types[n];
            if (type == 'f') v[n] = take_f32(&r);
            else if (type == 'd') v[n] = take_f64(&r);
            else v[n] = take(&r, type == 'b' ? 1 : type == 'h' ? 2 : 4);
            if (dump) type == 'c' ? printf(" #%08x", (unsigned)v[n]) : printf(" %g", v[n]);
        }
        switch (tag) {
        case 1: case 12: case 14:
            if (depth == 256) return "nested too deeply";
            stack[depth++] = (uint8_t)tag;
            if (tag == 1 && !(v[0] >= 0 && v[0] <= 1 && v[1] <= 1)) return "bad layer";
            break;
        case 2: case 13: case 15:
            if (depth == 0 || stack[--depth] != tag - 1) return "unbalanced push and pop";
            break;
        case 5: case 8: {
            double last = -INFINITY;
            if (v[n - 1] < 1) return "gradient without stops";
            for (int k = 0; k < (int)v[n - 1]; k++) {
                float at = take_f32(&r);
                uint32_t color = take(&r, 4);
                if (dump) printf(" [%g #%08x]", at, color);
                if (at < last) return "gradient stops out of order";
                last = at;
            }
            break;
        }
        case 7:
            if (v[4] > max_family || v[5] > 1 || !(v[2] > 0) || v[6] < 100 || v[6] > 1000) return "bad text style";
            if (v[15] == 0 || (size_t)(r.end - r.p) < (size_t)v[15]) return "bad text length";
            if (!valid_utf8(r.p, (size_t)v[15])) return "text is not UTF-8";
            if (dump) printf(" \"%.*s\"", (int)v[15], (const char *)r.p);
            r.p += (size_t)v[15];
            break;
        case 9:
            if (!(v[2] > 0 && v[3] > 0) || v[6] > 1) return "bad circle";
            break;
        case 10:
            if (!(v[2] > 0 && v[3] > 0 && v[8] > 0) || v[6] > 1 || v[7] > 2) return "bad circle stroke";
            for (int k = 0; k < (int)v[14]; k++) take_f32(&r);
            break;
        case 11:
            if (v[0] > 15 || v[1] > 2 || v[2] > 2 || v[12] < 2) return "bad path";
            for (int k = 0; k < (int)v[3]; k++) take_f32(&r);
            for (int k = 0; k < 2 * (int)v[12]; k++) {
                float at = take_f32(&r);
                if (dump && k < 8) printf("%s%g", k % 2 ? "," : " ", at);
            }
            break;
        case 16: case 17: {
            const size_t path = (size_t)v[n - 1];
            if (!(v[2] > 0 && v[3] > 0 && v[4] >= 0) || v[5] > (tag == 16 ? 3 : 2) || v[6] != 0) return "bad media box";
            if (!(v[7] >= 0 && v[7] <= 1) || (tag == 17 && !(v[8] >= 0))) return "bad opacity or time";
            if (path == 0 || (size_t)(r.end - r.p) < path || !valid_utf8(r.p, path)) return "bad media path";
            if (dump) printf(" \"%.*s\"", (int)path, (const char *)r.p);
            r.p += path;
            break;
        }
        }
        if (dump) printf("\n");
        if (r.problem) return r.problem;
    }
    if (depth != 0) return "layers left open";
    return r.p == r.end ? NULL : "bytes left over";
}

static uint64_t hash_bytes(const uint8_t *p, size_t n) {
    uint64_t h = 1469598103934665603u;
    for (size_t i = 0; i < n; i++) h = (h ^ p[i]) * 1099511628211u;
    return h;
}

// ---- Compositions ----------------------------------------------------------

static void read_string(const char *json, const char *key, char *out, size_t cap) {
    const char *at = strstr(json, key);
    size_t n = 0;
    if (at) {
        for (at += strlen(key); *at && *at != '"' && n + 1 < cap; at++) out[n++] = *at;
    }
    out[n] = 0;
}

static int read_int(const char *json, const char *key) {
    const char *at = strstr(json, key);
    return at ? atoi(at + strlen(key)) : -1;
}

static int list_compositions(uint64_t h, Comp *comps) {
    int64_t needed = mc_list_compositions(h, NULL, 0);
    CHECK(needed <= -2, "an empty buffer must report the needed size, got %lld: %s", (long long)needed, last_error(h));
    if (needed >= 0) return 0;
    char *json = calloc(1, (size_t)-needed + 1);
    CHECK(mc_list_compositions(h, (uint8_t *)json, (size_t)-needed) == -needed, "list: %s", last_error(h));
    int n = 0;
    for (char *at = strstr(json, "{\"id\""); at && n < MAX_COMPS; at = strstr(at + 1, "{\"id\"")) {
        Comp *c = &comps[n++];
        read_string(at, "\"id\":\"", c->id, sizeof c->id);
        read_string(at, "\"audio\":\"", c->audio, sizeof c->audio);
        c->width = read_int(at, "\"width\":");
        c->height = read_int(at, "\"height\":");
        c->fps = read_int(at, "\"fps\":");
        c->frames = read_int(at, "\"durationInFrames\":");
    }
    free(json);
    return n;
}

static int64_t render(uint64_t h, const Comp *c, int frame, uint8_t *out) {
    return mc_render_frame(h, (const uint8_t *)c->id, strlen(c->id), frame, out, OUT_CAP);
}

typedef struct {
    int frames, held;
    int64_t bytes, largest;
    double ms;
} Pass;

// Renders `limit` consecutive frames, timing the bridge alone. `hashes` is
// written when `record`, and compared otherwise.
static Pass step_through(uint64_t h, const Comp *c, int limit, uint8_t *out, uint8_t *previous, uint64_t *hashes,
                         bool record, uint64_t counts[TAGS]) {
    Pass pass = {0};
    int64_t before = -1;
    for (int frame = 0; frame < limit; frame++) {
        double start = now_ms();
        int64_t n = render(h, c, frame, out);
        pass.ms += now_ms() - start;
        if (n < 0) {
            CHECK(false, "%s frame %d: %lld %s", c->id, frame, (long long)n, last_error(h));
            break;
        }
        const char *problem = validate(out, (size_t)n, c, counts, false);
        CHECK(!problem, "%s frame %d: %s", c->id, frame, problem);
        if (n == before && memcmp(out, previous, (size_t)n) == 0) pass.held++;
        uint64_t hash = hash_bytes(out, (size_t)n);
        if (record) hashes[frame] = hash;
        else CHECK(hashes[frame] == hash, "%s frame %d differs from the first pass", c->id, frame);
        uint8_t *swap = previous;
        previous = out;
        out = swap;
        before = n;
        pass.frames++;
        pass.bytes += n;
        if (n > pass.largest) pass.largest = n;
    }
    return pass;
}

static int compare_u64(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}

// ---- Threads ---------------------------------------------------------------

typedef struct {
    const uint8_t *code;
    size_t code_len;
    const Comp *comp;
    const uint64_t *hashes;
    int first, count, wrong;
} Job;

static void *run_job(void *arg) {
    Job *job = arg;
    uint8_t *out = malloc(OUT_CAP);
    uint64_t h = open_bundle(job->code, job->code_len);
    for (int i = 0; i < job->count; i++) {
        int64_t n = render(h, job->comp, job->first + i, out);
        if (n < 0 || hash_bytes(out, (size_t)n) != job->hashes[job->first + i]) job->wrong++;
    }
    mc_free(h);
    free(out);
    return NULL;
}

// ---- Main ------------------------------------------------------------------

static void test_errors(uint64_t h, const Comp *c, uint8_t *out) {
    CHECK(mc_render_frame(h, (const uint8_t *)"nope", 4, 0, out, OUT_CAP) == -1, "unknown composition");
    CHECK(strstr(last_error(h), "Unknown composition") != NULL, "message: %s", last_error(h));
    CHECK(render(h, c, -1, out) == -1 && render(h, c, c->frames, out) == -1, "frames out of range");
    int64_t n = render(h, c, 0, out);
    CHECK(n > 0 && mc_last_error(h, out, OUT_CAP) == 0, "recovers after an error: %s", last_error(h));
    CHECK(mc_render_frame(h, (const uint8_t *)c->id, strlen(c->id), 0, out, (size_t)n - 1) == -n, "short buffer");
    CHECK(render(h, c, 0, out) == n, "retry after a short buffer");
    CHECK(mc_register_font(h, 0, 400, 0, (const uint8_t *)"not a font", 10) != 0, "bad font");

    uint64_t empty = mc_new();
    CHECK(render(empty, c, 0, out) == -1 && mc_list_compositions(empty, out, OUT_CAP) == -1, "no bundle");
    CHECK(mc_load_bundle(empty, (const uint8_t *)"throw new Error('boom')", 23) != 0, "bundle that throws");
    CHECK(strstr(last_error(empty), "boom") != NULL, "message: %s", last_error(empty));
    mc_free(empty);
    mc_free(0);
}

// ---- Images, videos and custom fonts ---------------------------------------

static uint8_t *put_be(uint8_t *p, uint64_t v, int size) {
    for (int i = size - 1; i >= 0; i--) *p++ = (uint8_t)(v >> (8 * i));
    return p;
}

static uint8_t *open_box(uint8_t *p, const char *type) {
    memcpy(p + 4, type, 4);
    return p + 8;
}

static void close_box(uint8_t *start, const uint8_t *end) { put_be(start, (uint64_t)(end - start), 4); }

// Writes the header of an MP4 file, without samples: 640x360, with a sound track or not.
static void write_mp4(const char *path, uint32_t milliseconds, bool sound) {
    uint8_t data[1024] = {0}, *p = data;
    uint8_t *box = p;
    p = open_box(p, "ftyp") + 8;
    close_box(box, p);
    // A box with a 64 bit size, which has to be skipped.
    p = open_box(put_be(p, 1, 4) - 4, "mdat");
    p = put_be(p, 24, 8) + 8;
    uint8_t *moov = p;
    p = open_box(p, "moov");
    box = p;
    p = open_box(p, "mvhd");
    put_be(p + 12, 1000, 4);
    put_be(p + 16, milliseconds, 4);
    p += 100;
    close_box(box, p);
    for (int i = 0; i < (sound ? 2 : 1); i++) {
        uint8_t *trak = p;
        p = open_box(p, "trak");
        box = p;
        p = open_box(p, "tkhd");
        if (i == 0) {
            put_be(p + 76, 640 << 16, 4);
            put_be(p + 80, 360 << 16, 4);
        }
        p += 84;
        close_box(box, p);
        uint8_t *mdia = p;
        p = open_box(p, "mdia");
        box = p;
        p = open_box(p, "hdlr");
        memcpy(p + 8, i == 0 ? "vide" : "soun", 4);
        p += 24;
        close_box(box, p);
        close_box(mdia, p);
        close_box(trak, p);
    }
    close_box(moov, p);
    FILE *file = fopen(path, "wb");
    CHECK(file && fwrite(data, 1, (size_t)(p - data), file) == (size_t)(p - data), "write %s", path);
    if (file) fclose(file);
}

static void write_text(const char *dir, const char *name, const char *text) {
    char path[1200];
    snprintf(path, sizeof path, "%s/%s", dir, name);
    FILE *file = fopen(path, "w");
    CHECK(file && fputs(text, file) >= 0, "write %s", path);
    if (file) fclose(file);
}

static uint8_t *le32(uint8_t *p, uint32_t v) {
    for (int i = 0; i < 4; i++) *p++ = (uint8_t)(v >> (8 * i));
    return p;
}

static uint8_t *le_f32(uint8_t *p, float v) {
    uint32_t bits;
    memcpy(&bits, &v, 4);
    return le32(p, bits);
}

// The bytes that the contract asks for; `time` < 0 makes an image.
static size_t media_command(uint8_t *out, const float box[5], float opacity, double time, const char *path) {
    uint8_t *p = out;
    *p++ = time < 0 ? 16 : 17;
    for (int i = 0; i < 5; i++) p = le_f32(p, box[i]);
    *p++ = 0; // fill
    *p++ = 0; // reserved
    p = le_f32(p, opacity);
    if (time >= 0) {
        uint64_t bits;
        memcpy(&bits, &time, 8);
        p = le32(le32(p, (uint32_t)bits), (uint32_t)(bits >> 32));
    }
    p = le32(p, (uint32_t)strlen(path));
    memcpy(p, path, strlen(path));
    return (size_t)(p - out) + strlen(path);
}

static void expect_media(const uint8_t *out, int64_t n, const char *what, const float box[5], float opacity, double time,
                         const char *path) {
    uint8_t wanted[2048];
    size_t len = media_command(wanted, box, opacity, time, path);
    CHECK(len == (time < 0 ? 31 : 39) + strlen(path), "%s: size of the command", what);
    CHECK(n > 0 && memmem(out, (size_t)n, wanted, len) != NULL, "%s: command not found", what);
}

typedef struct {
    const char *path;
    double values[4]; // start, trim, duration, volume
} Clip;

static void expect_clips(uint64_t h, const char *id, const Clip *wanted, int count) {
    static const char *const KEYS[] = {"\"timelineStartSec\":", "\"sourceTrimStartSec\":", "\"durationSec\":", "\"volume\":"};
    char json[8192], path[1200];
    int64_t needed = mc_list_audio_clips(h, (const uint8_t *)id, strlen(id), NULL, 0);
    int64_t n = mc_list_audio_clips(h, (const uint8_t *)id, strlen(id), (uint8_t *)json, sizeof json - 1);
    json[n > 0 ? n : 0] = 0;
    CHECK(needed <= -2 && n == -needed, "clips of %s: %lld and %lld bytes: %s", id, (long long)needed, (long long)n, last_error(h));
    printf("clips of %s: %s\n", id, json);
    const char *at = strstr(json, "{\"path\"");
    int found = 0;
    for (; at; at = strstr(at + 1, "{\"path\""), found++) {
        if (found >= count) continue;
        read_string(at, "\"path\":\"", path, sizeof path);
        CHECK(strcmp(path, wanted[found].path) == 0, "clip %d of %s: %s", found, id, path);
        for (int i = 0; i < 4; i++) {
            const char *value = strstr(at, KEYS[i]);
            const double got = value ? strtod(value + strlen(KEYS[i]), NULL) : NAN;
            CHECK(fabs(got - wanted[found].values[i]) < 1e-9, "clip %d of %s: %s%.17g", found, id, KEYS[i], got);
        }
    }
    CHECK(found == count, "%s has %d clips instead of %d", id, found, count);
}

static const char MEDIA_PROJECT[] =
    "import {makeProject} from '@motion-canvas/core';\n"
    "import media from './media?scene';\nimport sound from './sound?scene';\n"
    "import audio from './music.mp3';\n"
    "export default makeProject({name: 'mc-media', scenes: [media, sound], audio});\n";

static const char MEDIA_SCENE[] =
    "import {Img, Layout, Rect, Txt, Video, makeScene2D} from '@motion-canvas/2d';\n"
    "import {createRef} from '@motion-canvas/core';\n"
    "import picture from '%s/examples/baseline/frames/HelloMotion/frame-0075.png';\n"
    "import clip from './clip.MP4';\nimport font from './Any.ttf';\n"
    "const same = (what, got, wanted) => { if (JSON.stringify(got) !== JSON.stringify(wanted)) throw new Error(`${what}: ${JSON.stringify(got)}`); };\n"
    "const xy = v => [v.x, v.y];\n"
    "function* frames(n) { for (let i = 0; i < n; i++) yield; }\n"
    "export default makeScene2D(function* (view) {\n"
    "  if (!font.endsWith('/Any.ttf')) throw new Error(font);\n"
    "  same('probe', globalThis.__mc_probe_image(picture), [1920, 1080]);\n"
    "  same('video probe', globalThis.__mc_probe_video(clip), [640, 360, 2, 1]);\n"
    "  same('no video', globalThis.__mc_probe_video(picture), undefined);\n"
    "  let error = ''; try { globalThis.__mc_probe_image('/nope.png'); } catch (e) { error = e.message; }\n"
    "  same('missing image', error, 'Cannot read the image \"/nope.png\"');\n"
    "  const img = createRef(), video = createRef(), half = createRef(), row = createRef(), free = createRef(), over = createRef();\n"
    "  view.add(<>\n"
    "    <Img ref={img} src={() => picture} />\n"
    "    <Img ref={half} src={picture} width={960} x={-0} radius={20} opacity={0.5} clip />\n"
    "    <Img src={picture} height={108} x={100} rotation={90} stroke={'#fff'} lineWidth={2} shadowColor={'#000'} shadowBlur={9} opacity={0.5} />\n"
    "    <Layout layout ref={row} width={500} alignItems={'center'}><Img ref={free} src={picture} height={54} /><Rect grow={1} height={10} /></Layout>\n"
    "    <Img ref={over} src={picture} size={[100, 100]} alpha={0.25} />\n"
    "    <Txt fill={'#fff'} fontFamily={'\"Impact\", sans-serif'} text={'custom'} /><Txt fill={'#fff'} fontFamily={'nope, comic sans ms'} text={'other'} />\n"
    "    <Txt fill={'#fff'} fontFamily={'Inter, Impact'} text={'inter'} /><Txt fill={'#fff'} fontFamily={'JetBrains Mono, Impact'} text={'mono'} />\n"
    "    <Video ref={video} src={clip} width={320} position={[-800, -450]} radius={[8, 8, 8, 8]} />\n"
    "  </>);\n"
    "  same('natural', xy(img().naturalSize()), [1920, 1080]);\n"
    "  same('auto', [img().width(), img().height()], [1920, 1080]);\n"
    "  same('src', img().src(), picture);\n"
    "  same('ratio', xy(half().size()), [960, 540]);\n"
    "  same('flex', [xy(free().size()), xy(row().size()), free().x()], [[96, 54], [500, 54], -202]);\n"
    "  same('box', xy(over().size()), [100, 100]);\n"
    "  same('video', [xy(video().size()), xy(video().position()), video().isPlaying(), video().getCurrentTime()], [[320, 180], [-800, -450], false, 0]);\n"
    "  same('signals', [video().volume(), video().playbackRate(), video().loop()], [1, 1, false]);\n"
    "  video().seek(1.0);\n"
    "  video().play();\n"
    "  same('playing', [video().isPlaying(), video().getCurrentTime()], [true, 1]);\n"
    "  yield* frames(10);\n"
    "  video().pause();\n"
    "  yield* frames(2);\n"
    "  video().volume(0.5); video().playbackRate(1).play();\n"
    "  yield* frames(30);\n"
    "});\n";

// 60 frames: loops, a mute, a removal, a double speed, and a clip without sound.
static const char SOUND_SCENE[] =
    "import {Video, makeScene2D} from '@motion-canvas/2d';\n"
    "import {createRef} from '@motion-canvas/core';\n"
    "import clip from './clip.MP4';\nimport silent from './silent.mov';\n"
    "function* frames(n) { for (let i = 0; i < n; i++) yield; }\n"
    "export default makeScene2D(function* (view) {\n"
    "  const video = createRef();\n"
    "  view.add(<><Video ref={video} src={clip} loop play /><Video src={silent} play /></>);\n"
    "  video().seek(1.5);\n"
    "  yield* frames(30);\n"
    "  video().volume(0);\n"
    "  yield* frames(15);\n"
    "  video().volume(2).playbackRate(2);\n"
    "  yield* frames(8);\n"
    "  video().remove();\n"
    "  yield* frames(7);\n"
    "});\n";

static int test_media(void) {
    char dir[] = "/tmp/hgb_mc_media.XXXXXX", root[1024], text[8192], clip[1200], silent[1200], music[1200], picture[1200];
    CHECK(mkdtemp(dir) && getcwd(root, sizeof root), "temporary folder");
    snprintf(clip, sizeof clip, "%s/clip.MP4", dir);
    snprintf(silent, sizeof silent, "%s/silent.mov", dir);
    snprintf(music, sizeof music, "%s/music.mp3", dir);
    snprintf(picture, sizeof picture, "%s/examples/baseline/frames/HelloMotion/frame-0075.png", root);
    write_mp4(clip, 2000, true);
    write_mp4(silent, 2000, false);
    write_text(dir, "music.mp3", "");
    write_text(dir, "Any.ttf", "");
    write_text(dir, "project.ts", MEDIA_PROJECT);
    write_text(dir, "project.meta", "{\"shared\":{\"size\":{\"x\":1920,\"y\":1080},\"audioOffset\":-0.25},\"rendering\":{\"fps\":30}}");
    snprintf(text, sizeof text, MEDIA_SCENE, root);
    write_text(dir, "media.tsx", text);
    write_text(dir, "sound.tsx", SOUND_SCENE);
    snprintf(text, sizeof text, "bun js/mc/bundle.mjs %s/project.ts %s/bundle.js", dir, dir);
    CHECK(system(text) == 0, "bundling failed: %s", text);

    snprintf(text, sizeof text, "%s/bundle.js", dir);
    size_t len = 0;
    uint8_t *code = read_file(text, &len), *out = malloc(OUT_CAP), *again = malloc(OUT_CAP);
    if (!code || !out || !again) return 1;
    uint64_t h = open_bundle(code, len);
    const struct { uint8_t family; const char *path; } custom[] = {
        {3, "/System/Library/Fonts/Supplemental/Impact.ttf"}, {4, "/System/Library/Fonts/Supplemental/Comic Sans MS.ttf"}};
    for (int i = 0; i < 2; i++) {
        size_t size = 0;
        uint8_t *font = read_file(custom[i].path, &size);
        CHECK(font && mc_register_font(h, custom[i].family, 400, 0, font, size) == 0, "%s: %s", custom[i].path, last_error(h));
        free(font);
    }
    max_family = 4;

    const Comp media = {.id = "media", .width = 1920, .height = 1080, .fps = 30};
    uint64_t counts[TAGS] = {0};
    const float video_box[5] = {0, 0, 320, 180, 8};
    for (int frame = 0; frame < 42; frame++) {
        int64_t n = render(h, &media, frame, out);
        CHECK(n > 0, "frame %d: %s", frame, last_error(h));
        if (n <= 0) break;
        const char *problem = validate(out, (size_t)n, &media, counts, false);
        CHECK(!problem, "frame %d: %s", frame, problem);
        // Plays 10 frames from 1 s, rests for 2, and stops at the end of the clip.
        double base = 1.0 + 10 / 30.0, time = frame <= 10 ? 1.0 + frame / 30.0 : frame <= 12 ? base : base + (frame - 12) / 30.0;
        if (time > 2) time = 2;
        char what[32];
        snprintf(what, sizeof what, "video at %d", frame);
        // Rounding may differ in the last bit after the pause: check those within a microsecond instead.
        if (frame <= 10 || time == 2) {
            expect_media(out, n, what, video_box, 1, time, clip);
        } else {
            uint8_t wanted[2048], *at = NULL;
            size_t size = media_command(wanted, video_box, 1, time, clip);
            at = memmem(out, (size_t)n, wanted, 27);
            double got = -1;
            if (at) memcpy(&got, at + 27, 8);
            CHECK(at && fabs(got - time) < 1e-6 && memcmp(at + 35, wanted + 35, size - 35) == 0, "%s: %.17g", what, got);
        }
        if (frame > 0) continue;
        expect_media(out, n, "image", (const float[]){0, 0, 1920, 1080, 0}, 1, -1, picture);
        expect_media(out, n, "rounded image", (const float[]){480, 270, 960, 540, 20}, 0.5f, -1, picture);
        expect_media(out, n, "turned image", (const float[]){964, 486, 192, 108, 0}, 1, -1, picture);
        expect_media(out, n, "flex image", (const float[]){710, 513, 96, 54, 0}, 1, -1, picture);
        expect_media(out, n, "stretched image", (const float[]){910, 490, 100, 100, 0}, 0.25f, -1, picture);
        const struct { uint8_t family; const char *text; } runs[] = {{3, "custom"}, {4, "other"}, {0, "inter"}, {1, "mono"}};
        for (int i = 0; i < 4; i++) {
            // The text is the last field, 37 bytes and its length after the family.
            uint8_t *at = memmem(out, (size_t)n, runs[i].text, strlen(runs[i].text));
            while (at && at[-37] != runs[i].family) at = memmem(at + 1, (size_t)(out + n - at - 1), runs[i].text, strlen(runs[i].text));
            CHECK(at != NULL, "font family of %s", runs[i].text);
        }
    }
    CHECK(counts[16] == 5 * 42 && counts[17] == 42, "%llu images, %llu videos", (unsigned long long)counts[16], (unsigned long long)counts[17]);

    // Seeking gives the same bytes as playing.
    int64_t n = render(h, &media, 7, out);
    CHECK(render(h, &media, 30, again) > 0 && render(h, &media, 7, again) == n && memcmp(out, again, (size_t)n) == 0, "seek");
    CHECK(mc_list_audio_clips(h, (const uint8_t *)"nope", 4, out, OUT_CAP) == -1 && strstr(last_error(h), "Unknown composition"),
          "clips of an unknown composition: %s", last_error(h));

    // The second scene starts after 42 frames, and the project ends one frame after it.
    const Clip clips[] = {
        {music, {0, 0.25, 103 / 30.0, 1}},
        {clip, {0, 1, 10 / 30.0, 1}},
        {clip, {12 / 30.0, 1 + 10 / 30.0, 20 / 30.0, 0.5}},
        {clip, {1.4, 1.5, 0.5, 1}},
        {clip, {1.9, 0, 0.5, 1}},
    };
    const Clip alone[] = {{clip, {0, 1.5, 0.5, 1}}, {clip, {0.5, 0, 0.5, 1}}};
    expect_clips(h, "mc-media", clips, 5);
    expect_clips(h, "media", clips + 1, 2);
    expect_clips(h, "sound", alone, 2);
    mc_free(h);
    free(code);
    free(out);
    free(again);
    snprintf(text, sizeof text, "rm -r '%s'", dir);
    CHECK(system(text) == 0, "clean up");
    printf(failures ? "\n%d checks FAILED\n" : "\nAll checks passed\n", failures);
    return failures != 0;
}

int main(int argc, char **argv) {
    const char *path = argc > 1 ? argv[1] : "/tmp/hgb_mc_fixture.bundle.js";
    const char *mode = argc > 2 ? argv[2] : "full";
    if (strcmp(mode, "media") == 0) return test_media();
    size_t code_len = 0;
    uint8_t *code = read_file(path, &code_len);
    if (!code) {
        printf("Cannot read %s\n", path);
        return 2;
    }
    uint8_t *out = malloc(OUT_CAP), *previous = malloc(OUT_CAP);
    uint64_t counts[TAGS] = {0};
    static Comp comps[MAX_COMPS];
    double start = now_ms();
    uint64_t h = open_bundle(code, code_len);
    printf("load bundle and fonts: %.1f ms\n", now_ms() - start);

    if (strcmp(mode, "dump") == 0 && argc > 4) {
        Comp c = {.width = 1920, .height = 1080};
        snprintf(c.id, sizeof c.id, "%s", argv[3]);
        int64_t n = render(h, &c, atoi(argv[4]), out);
        const char *problem = n < 0 ? last_error(h) : validate(out, (size_t)n, &c, counts, true);
        if (problem) printf("%s\n", problem);
        mc_free(h);
        return problem != NULL;
    }

    start = now_ms();
    int count = list_compositions(h, comps);
    printf("list compositions (plays every scene): %.1f ms\n", now_ms() - start);
    int scene_frames = 0;
    for (int i = 0; i < count; i++) {
        const Comp *c = &comps[i];
        printf("  %-24s %dx%d@%d %6d frames %8.2f s %s\n", c->id, c->width, c->height, c->fps, c->frames,
               (double)c->frames / c->fps, c->audio);
        CHECK(c->width == 1920 && c->height == 1080 && c->fps == 30, "format of %s", c->id);
        if (i > 0) scene_frames += c->frames;
    }
    CHECK(count >= 2, "%d compositions", count);
    if (count < 2) return 1;
    CHECK(scene_frames + 1 == comps[0].frames, "scenes add up to %d", scene_frames);
    CHECK(comps[0].audio[0] == 0 || comps[0].audio[0] == '/', "audio path %s", comps[0].audio);
    test_errors(h, &comps[1], out);

    if (strcmp(comps[0].id, "mc-fixture") == 0) {
        CHECK(count == 3 && strcmp(comps[1].id, "first") == 0 && strcmp(comps[2].id, "second") == 0, "scene order");
        CHECK(comps[0].frames == 50, "%d frames", comps[0].frames);
        // A line break in the text of a <Txt> starts a new line.
        int64_t length = render(h, &comps[1], 0, out);
        CHECK(length > 0 && memmem(out, (size_t)length, "\x0a\0\0\0First line", 14) &&
                  memmem(out, (size_t)length, "\x0c\0\0\0second line.", 16),
              "text with a line break");
    }

    const bool full = strcmp(mode, "full") == 0;
    uint64_t *hashes = calloc((size_t)comps[0].frames, sizeof *hashes);
    if (!full) {
        // A little of every scene, and a second bundle load on the same handle.
        for (int round = 0; round < 2; round++) {
            for (int i = 1; i < count; i++) step_through(h, &comps[i], comps[i].frames < 400 ? comps[i].frames : 400, out, previous, hashes, true, counts);
            CHECK(mc_load_bundle(h, code, code_len) == 0, "reload: %s", last_error(h));
        }
    } else {
        printf("\nEvery frame of every scene:\n");
        Pass total = {0};
        for (int i = 1, base = 0; i < count; base += comps[i++].frames) {
            Pass p = step_through(h, &comps[i], comps[i].frames, out, previous, hashes + base, true, counts);
            printf("  %-24s %6d frames %6d drawn %6d held %8.1f ms %7.0f fps  max %lld KB\n", comps[i].id, p.frames,
                   p.frames - p.held, p.held, p.ms, p.frames / p.ms * 1e3, (long long)p.largest / 1024);
            total.frames += p.frames;
            total.held += p.held;
            total.bytes += p.bytes;
            total.ms += p.ms;
        }
        printf("  %-24s %6d frames %6d drawn %6d held %8.1f ms %7.0f fps  %lld MB\n", "total", total.frames,
               total.frames - total.held, total.held, total.ms, total.frames / total.ms * 1e3,
               (long long)total.bytes >> 20);
        printf("  commands:");
        for (int tag = 1; tag < TAGS; tag++) printf(" %s=%llu", NAMES[tag], (unsigned long long)counts[tag]);
        printf("\n");

        // The project is the scenes one after another, plus the closing frame.
        int64_t n = render(h, &comps[0], comps[0].frames - 1, out);
        CHECK(n > 0, "closing frame: %s", last_error(h));
        hashes[comps[0].frames - 1] = hash_bytes(out, n > 0 ? (size_t)n : 0);
        Pass p = step_through(h, &comps[0], comps[0].frames, out, previous, hashes, false, counts);
        printf("\nWhole project: %d frames, %d differ from the frame before, %d byte-identical holds, %.1f ms, %.0f fps\n",
               p.frames, p.frames - p.held, p.held, p.ms, p.frames / p.ms * 1e3);
        uint64_t *sorted = malloc((size_t)p.frames * sizeof *sorted);
        memcpy(sorted, hashes, (size_t)p.frames * sizeof *sorted);
        qsort(sorted, (size_t)p.frames, sizeof *sorted, compare_u64);
        int distinct = p.frames > 0;
        for (int i = 1; i < p.frames; i++) distinct += sorted[i] != sorted[i - 1];
        printf("Distinct frames: %d\n", distinct);
        free(sorted);

        // Seeking anywhere gives the same bytes as playing up to it.
        srand(7);
        start = now_ms();
        for (int i = 0; i < 40; i++) {
            int frame = rand() % comps[0].frames;
            n = render(h, &comps[0], frame, out);
            CHECK(n > 0 && hash_bytes(out, (size_t)n) == hashes[frame], "seek to %d", frame);
        }
        printf("Random seeks: %.1f ms each\n", (now_ms() - start) / 40);

        enum { THREADS = 6, EACH = 1500 };
        pthread_t threads[THREADS];
        Job jobs[THREADS];
        for (int i = 0; i < THREADS; i++) {
            int first = i * (comps[0].frames / THREADS), left = comps[0].frames - first;
            jobs[i] = (Job){code, code_len, &comps[0], hashes, first, left < EACH ? left : EACH, 0};
            pthread_create(&threads[i], NULL, run_job, &jobs[i]);
        }
        for (int i = 0; i < THREADS; i++) {
            pthread_join(threads[i], NULL);
            CHECK(jobs[i].wrong == 0, "thread %d: %d wrong frames", i, jobs[i].wrong);
        }
        printf("%d threads with their own handles: done\n", THREADS);
    }
    free(hashes);
    mc_free(h);
    free(out);
    free(previous);
    free(code);
    printf(failures ? "\n%d checks FAILED\n" : "\nAll checks passed\n", failures);
    return failures != 0;
}
