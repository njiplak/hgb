// Standalone test for qjs_bridge: decodes every frame of the example
// compositions with an independent SIR1 parser and checks it against expected
// values derived from the composition sources.
//
//   bun js/bundle.mjs examples/src/index.ts /tmp/examples.bundle.js
//   bun js/bundle.mjs js/fixtures/media/index.tsx /tmp/media.bundle.js
//   clang -O2 -Wall -Wextra csrc/qjs_bridge.c csrc/test_qjs_bridge.c \
//     vendor/quickjs/{quickjs,libregexp,libunicode,dtoa}.c -o /tmp/test_qjs_bridge \
//     -framework ImageIO -framework CoreFoundation
//   /tmp/test_qjs_bridge [examples.bundle.js [media.bundle.js]]

#include "qjs_bridge.h"

#include <math.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define FAIL(...) \
    do { \
        fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
        fprintf(stderr, __VA_ARGS__); \
        fputc('\n', stderr); \
        exit(1); \
    } while (0)
#define CHECK(cond, ...) \
    do { \
        if (!(cond)) FAIL(__VA_ARGS__); \
    } while (0)

enum { CAP = 1 << 20, MAX_NODES = 256 };

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec * 1e3 + (double)t.tv_nsec / 1e6;
}

static const uint8_t *bytes(const char *s) { return (const uint8_t *)s; }

static const char *last_error(uint64_t h) {
    static _Thread_local char text[4096];
    int64_t n = qjs_last_error(h, (uint8_t *)text, sizeof text - 1);
    text[n] = 0;
    return text;
}

static int64_t render(uint64_t h, const char *id, const char *props, int frame, uint8_t *out, size_t cap) {
    return qjs_render_frame(h, bytes(id), strlen(id), bytes(props), strlen(props), frame, out, cap);
}

static size_t must_render(uint64_t h, const char *id, int frame, uint8_t *out) {
    int64_t n = render(h, id, "", frame, out, CAP);
    CHECK(n > 0, "%s frame %d: %s", id, frame, last_error(h));
    return (size_t)n;
}

// ---- SIR1 parser -----------------------------------------------------------

enum {
    WIDTH = 16, HEIGHT = 20, MAX_WIDTH = 24, LEFT = 28, TOP = 32, GROW = 44, SHRINK = 48, PAD_TOP = 56,
    PAD_LEFT = 68, MARGIN_TOP = 72, ROW_GAP = 88, COL_GAP = 92, BORDER_WIDTH = 100, RADIUS = 108,
    OPACITY = 112, FONT_SIZE = 120, LINE_HEIGHT = 128,
};

typedef struct {
    const uint8_t *p; // fixed header
    int parent, stops;
    bool text, has_shadow, has_transform;
    float angle, stop_pos[8], shadow[4], m[6];
    uint32_t stop_color[8], shadow_color, text_len;
    const char *str; // text, or the path of an image or video
    const uint8_t *media; // payload of an image, video or drawing
} Node;
typedef struct {
    uint32_t w, h, count;
    Node nodes[MAX_NODES];
} Scene;

static uint32_t u32(const uint8_t *p) {
    return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}
static uint16_t u16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static float f32(const uint8_t *p) {
    uint32_t bits = u32(p);
    CHECK(bits != 0x80000000u, "negative zero in output");
    float f;
    memcpy(&f, &bits, 4);
    CHECK(f == f ? !isinf(f) : bits == 0x7fc00000u, "non-canonical float %08x", bits);
    return f;
}
static float at(const Node *n, int offset) { return f32(n->p + offset); }
static uint32_t color_at(const Node *n, int offset) { return u32(n->p + offset); }

static void parse(const uint8_t *data, size_t len, Scene *s) {
    CHECK(len >= 20 && memcmp(data, "SIR1", 4) == 0, "bad magic");
    CHECK(u16(data + 4) == 1 && u16(data + 6) == 0, "bad version or flags");
    s->w = u32(data + 8);
    s->h = u32(data + 12);
    s->count = u32(data + 16);
    CHECK(s->count >= 1 && s->count <= MAX_NODES, "node_count %u", s->count);
    size_t o = 20;
    for (uint32_t i = 0; i < s->count; i++) {
        Node *n = &s->nodes[i];
        memset(n, 0, sizeof *n);
        CHECK(len - o >= 132, "node %u truncated", i);
        const uint8_t *p = n->p = data + o;
        o += 132;
        static const uint8_t max[8] = {4, 1, 3, 1, 1, 3, 3, 1};
        for (int k = 0; k < 8; k++) CHECK(p[k] <= max[k], "node %u: enum byte %d = %d", i, k, p[k]);
        for (int k = 12; k < 15; k++) CHECK(p[k] <= 2, "node %u: unit byte %d", i, k);
        n->text = p[0] == 1;
        n->parent = (int32_t)u32(p + 8);
        // Preorder: the parent is the previous node or one of its ancestors.
        if (i == 0) CHECK(n->parent == -1, "root has a parent");
        else {
            int a = (int)i - 1;
            while (a >= 0 && a != n->parent) a = s->nodes[a].parent;
            CHECK(a >= 0 && s->nodes[a].p[0] == 0, "node %u: parent %d breaks preorder", i, n->parent);
        }
        for (int k = 16; k < 132; k += 4) {
            if (k != 96 && k != 104 && k != 116 && k != 124) {
                float v = at(n, k);
                CHECK(v == v || (k >= MAX_WIDTH && k < GROW), "node %u: NaN at offset %d", i, k);
            }
        }
        CHECK(at(n, OPACITY) >= 0 && at(n, OPACITY) <= 1, "node %u: opacity", i);
        CHECK(p[127] <= 1 && (p[15] & 0x0C) == 0, "node %u: font style or reserved bits", i);
        n->has_shadow = p[15] & 1;
        n->has_transform = p[15] & 2;
        n->stops = p[15] >> 4;
        size_t extra = (n->stops ? 4 + 8 * (size_t)n->stops : 0) + (n->has_shadow ? 20 : 0) +
                       (n->has_transform ? 24 : 0) + (n->text ? 4 : 0);
        CHECK(n->stops <= 8 && len - o >= extra, "node %u: optional sections truncated", i);
        p = data + o;
        o += extra;
        if (n->stops) {
            n->angle = f32(p);
            p += 4;
            for (int k = 0; k < n->stops; k++, p += 8) {
                n->stop_pos[k] = f32(p);
                n->stop_color[k] = u32(p + 4);
                CHECK(n->stop_pos[k] >= (k ? n->stop_pos[k - 1] : 0) && n->stop_pos[k] <= 1, "node %u: stops", i);
            }
        }
        if (n->has_shadow) {
            for (int k = 0; k < 4; k++) n->shadow[k] = f32(p + 4 * k);
            n->shadow_color = u32(p + 16);
            p += 20;
        }
        if (n->has_transform) {
            for (int k = 0; k < 6; k++) n->m[k] = f32(p + 4 * k);
            p += 24;
        }
        if (n->text) {
            n->text_len = u32(p);
            n->str = (const char *)p + 4;
            CHECK(n->text_len > 0 && len - o >= n->text_len, "node %u: text truncated", i);
            o += n->text_len;
        }
        if (n->p[0] >= 2) {
            static const size_t fixed[3] = {1, 14, 16};
            const size_t head = fixed[n->p[0] - 2];
            n->media = data + o;
            CHECK(len - o >= head + 4, "node %u: media truncated", i);
            n->text_len = u32(n->media + head);
            n->str = (const char *)n->media + head + 4;
            o += head + 4;
            CHECK(len - o >= n->text_len, "node %u: media truncated", i);
            o += n->text_len;
        }
    }
    CHECK(o == len, "%zu trailing bytes", len - o);
}

static bool text_is(const Node *n, const char *text) {
    return n->text && n->text_len == strlen(text) && memcmp(n->str, text, n->text_len) == 0;
}

// Index of the text node `text`, which must exist with the given typography.
static int find_text(const Scene *s, const char *text, float size, int weight, uint32_t color, float line_height) {
    for (uint32_t i = 0; i < s->count; i++) {
        const Node *n = &s->nodes[i];
        if (!text_is(n, text)) continue;
        CHECK(at(n, FONT_SIZE) == size && u16(n->p + 124) == weight && color_at(n, 116) == color &&
                  at(n, LINE_HEIGHT) == line_height,
              "\"%s\": %g px, weight %d, color %08x, line-height %g", text, at(n, FONT_SIZE), u16(n->p + 124),
              color_at(n, 116), at(n, LINE_HEIGHT));
        return (int)i;
    }
    FAIL("text \"%s\" not found", text);
}

static void near(const char *what, int frame, double got, double want) {
    CHECK(fabs(got - want) <= 1e-4 * fmax(1, fabs(want)), "frame %d: %s = %.9g, want %.9g", frame, what, got, want);
}

static void check_transform(const char *what, int frame, const Node *n, const double want[6]) {
    CHECK(n->has_transform, "frame %d: %s has no transform", frame, what);
    for (int k = 0; k < 6; k++) near(what, frame, n->m[k], want[k]);
}

// ---- HelloMotion -----------------------------------------------------------

static double clamp01(double t) { return t < 0 ? 0 : t > 1 ? 1 : t; }

static void check_hello(const Scene *s, int f) {
    static const struct {
        const char *title, *body;
        uint32_t color;
    } CARDS[3] = {
        {"Interpolate", "Map frames to values", 0xff7a59ff},
        {"Spring", "Physics-based easing", 0xffc857ff},
        {"Sequence", "Shift time per layer", 0x4fd1c5ff},
    };
    int cards = (f >= 25) + (f >= 35) + (f >= 45);
    bool line = f >= 70;
    CHECK(s->w == 1920 && s->h == 1080, "canvas %ux%u", s->w, s->h);
    CHECK(s->count == (uint32_t)(7 + 7 * cards + line), "frame %d: %u nodes", f, s->count);

    const Node *bg = &s->nodes[1];
    CHECK(bg->p[1] == 1 && bg->stops == 2 && bg->stop_color[0] == 0x0b1026ff && bg->stop_color[1] == 0x2a1f5cff &&
              bg->stop_pos[0] == 0 && bg->stop_pos[1] == 1,
          "frame %d: background gradient", f);
    near("gradient angle", f, bg->angle, 120 + 40.0 * f / 149);

    // damping 200 is overdamped, which uses the critically damped curve (omega = 10).
    double t = f / 30.0, enter = 1 - exp(-10 * t) * (1 + 10 * t);
    const Node *title = &s->nodes[2];
    near("title opacity", f, at(title, OPACITY), enter);
    check_transform("title", f, title, (double[]){1, 0, 0, 1, 0, 60 * (1 - enter)});
    CHECK(at(title, LEFT) == 160 && at(title, TOP) == 170, "title position");
    find_text(s, "Hello, Motion", 148, 800, 0xffffffff, 1.1f);
    find_text(s, "Every pixel is a function of the frame number.", 44, 400, 0xb9c3e6ff, -1.0f);

    for (int c = 0; c < cards; c++) {
        int cf = f - 25 - 10 * c;
        const Node *wrap = &s->nodes[7 + 7 * c], *card = wrap + 1, *icon = wrap + 2;
        CHECK(at(wrap, LEFT) == 160 + 550 * c && at(wrap, TOP) == 530 && wrap->p[1] == 1, "card %d position", c);
        CHECK(card->p[12] == 1 && at(card, WIDTH) == 500 && card->p[13] == 1 && at(card, HEIGHT) == 340 &&
                  card->p[7] == 1 && at(card, PAD_TOP) == 44 && at(card, PAD_LEFT) == 44 &&
                  at(card, RADIUS) == 36 && color_at(card, 96) == 0x1c2550ff && at(card, BORDER_WIDTH) == 2 &&
                  color_at(card, 104) == 0x34407aff,
              "card %d box", c);
        CHECK(card->has_shadow && card->shadow[0] == 0 && card->shadow[1] == 24 && card->shadow[2] == 48 &&
                  card->shadow[3] == 0 && card->shadow_color == 0x00000059,
              "card %d shadow", c);
        // Damped oscillator with damping 12, mass 0.8, stiffness 100.
        double ct = cf / 30.0, decay = 12 / (2 * 0.8), omega = sqrt(100 / 0.8 - decay * decay);
        double e = 1 - exp(-decay * ct) * (cos(omega * ct) + decay / omega * sin(omega * ct));
        double scale = 0.8 + 0.2 * e, r = (-90 + 90 * e) * M_PI / 180;
        near("card opacity", f, at(card, OPACITY), clamp01(cf / 10.0));
        check_transform("card", f, card, (double[]){scale, 0, 0, scale, 0, (1 - e) * 220 + sin(cf / 18.0) * 8});
        check_transform("icon", f, icon, (double[]){cos(r), -sin(r), sin(r), cos(r), 0, 0});
        CHECK(color_at(icon, 96) == CARDS[c].color, "icon %d color", c);
        CHECK(find_text(s, CARDS[c].title, 52, 600, 0xffffffff, -1.0f) == 11 + 7 * c, "card %d title order", c);
        CHECK(find_text(s, CARDS[c].body, 32, 400, 0xb9c3e6ff, -1.0f) == 13 + 7 * c, "card %d body order", c);
    }
    if (line) {
        const Node *u = &s->nodes[s->count - 1];
        double x = clamp01((f - 70) / 45.0);
        double y = x < 0.5 ? 4 * x * x * x : 1 - pow(2 - 2 * x, 3) / 2;
        near("underline width", f, at(u, WIDTH), 1600 * y);
        CHECK(u->stops == 3 && u->angle == 90 && u->stop_pos[1] == 0.5f && u->stop_color[0] == 0xff7a59ff &&
                  u->stop_color[1] == 0xffc857ff && u->stop_color[2] == 0x4fd1c5ff,
              "underline gradient");
    }
}

// ---- SlidesCaptions --------------------------------------------------------

static double ease_out(int frame, int delay) { return 1 - pow(1 - clamp01((frame - delay) / 16.0), 3); }

static void check_slides(const Scene *s, int f, int total) {
    static const struct {
        const char *kicker, *title, *body, *caption;
        uint32_t nodes;
    } SLIDES[3] = {
        {"Layout", "Long text has to wrap the same way every time",
         "This paragraph is wide enough to break across several lines. Line breaks depend on glyph advances, "
         "kerning and the width of the container, so a single wrong measurement moves every word that follows it.",
         "Words appear one at a time and then hold still", 37},
        {"Flexbox", "Three columns share the row", NULL, "Equal widths, equal heights, different amounts of text", 47},
        {"Repetition", "Most frames in a slideshow never change",
         "Once the entrance and the caption are finished, the picture stays identical until the next slide.",
         "A renderer can skip work when nothing has moved", 49},
    };
    int index = f / 100, k = index % 3, sf = f % 100;
    CHECK(s->w == 1920 && s->h == 1080, "canvas %ux%u", s->w, s->h);
    CHECK(s->count == SLIDES[k].nodes, "frame %d: %u nodes, want %u", f, s->count, SLIDES[k].nodes);
    CHECK(color_at(&s->nodes[1], 96) == 0xf4f6fbff, "background");

    const Node *content = &s->nodes[4], *head = &s->nodes[5];
    CHECK(content->p[2] == 1 && content->p[3] == 1 && content->p[5] == 1 && at(content, GROW) == 1 &&
              at(content, SHRINK) == 1 && at(content, PAD_TOP) == 60 && at(content, PAD_LEFT) == 140 &&
              at(content, ROW_GAP) == 48,
          "frame %d: content box", f);
    double heading = ease_out(sf, 0), body = ease_out(sf, 8);
    near("heading opacity", f, at(head, OPACITY), heading);
    check_transform("heading", f, head, (double[]){1, 0, 0, 1, (1 - heading) * -60, 0});
    find_text(s, SLIDES[k].kicker, 34, 600, 0x2447c5ff, -1.0f);
    int title = find_text(s, SLIDES[k].title, 88, 800, 0x141a2eff, 1.15f);
    const Node *wrap = &s->nodes[title + 1];
    near("body opacity", f, at(wrap, OPACITY), body);
    check_transform("body", f, wrap, (double[]){1, 0, 0, 1, 0, (1 - body) * 40});
    if (SLIDES[k].body) find_text(s, SLIDES[k].body, 42, 400, 0x475069ff, 1.5f);
    if (k == 1) {
        find_text(s, "Stretch", 44, 600, 0x141a2eff, -1.0f);
        find_text(s, "Spacing comes from the container.", 32, 400, 0x475069ff, 1.5f);
    }
    if (k == 2) find_text(s, "rounded corners", 34, 600, 0x2447c5ff, -1.0f);

    // Caption words: <span> box + text each, just before the two progress bar boxes.
    char caption[128];
    strcpy(caption, SLIDES[k].caption);
    int words = 1, w = 0;
    for (const char *c = caption; *c; c++) words += *c == ' ';
    double step = 36.0 / words;
    const Node *span = &s->nodes[s->count - 2 - 2 * (uint32_t)words];
    CHECK(at(span - 1, COL_GAP) == 16 && at(span - 1, ROW_GAP) == 0 && span[-1].p[4] == 1, "caption row");
    for (char *save, *word = strtok_r(caption, " ", &save); word; word = strtok_r(NULL, " ", &save), span += 2, w++) {
        double start = 12 + w * step, shown = clamp01((sf - start) / 2);
        bool active = sf >= start && sf < start + step;
        CHECK(span->p[2] == 2 && text_is(span + 1, word), "frame %d: caption word %d", f, w);
        CHECK(color_at(span + 1, 116) == (active ? 0xffd166ff : 0xffffffff), "frame %d: word %d color", f, w);
        near("word opacity", f, at(span, OPACITY), shown);
        check_transform("word", f, span, (double[]){1, 0, 0, 1, 0, (1 - shown) * 14});
    }
    const Node *bar = &s->nodes[s->count - 1];
    CHECK(bar->p[12] == 2 && bar->p[13] == 2 && at(bar, HEIGHT) == 100, "progress bar units");
    near("progress", f, at(bar, WIDTH), 100 * (index + heading) / total);
}

// ---- Bridge behaviour ------------------------------------------------------

typedef struct {
    uint8_t *data;
    size_t len;
} Frame;

// Update this when examples/src/03-hgb-launch changes.
#define HGB_LAUNCH_HASH 0xfb0645ec4c1ff7b2u

static Frame hello[150], slides[300];
static const uint8_t *bundle;
static size_t bundle_len;

static uint64_t open_bundle(void) {
    uint64_t h = qjs_new();
    CHECK(h != 0, "qjs_new");
    CHECK(qjs_load_bundle(h, bundle, bundle_len) == 0, "load: %s", last_error(h));
    return h;
}

static void expect_same(uint64_t h, const char *id, int f, const Frame *want, uint8_t *out) {
    size_t n = must_render(h, id, f, out);
    CHECK(n == want->len && memcmp(out, want->data, n) == 0, "%s frame %d is not deterministic", id, f);
}

// Default pthread stacks (512 KiB on macOS); each thread interleaves the two
// compositions in a different order.
static void *worker(void *arg) {
    int seed = (int)(intptr_t)arg;
    uint8_t *out = malloc(CAP);
    uint64_t h = open_bundle();
    for (int i = 299; i >= 0; i--) {
        int f = (i * 7 + seed * 31) % 300;
        expect_same(h, "SlidesCaptions", f, &slides[f], out);
        if (f < 150) expect_same(h, "HelloMotion", f, &hello[f], out);
    }
    qjs_free(h);
    free(out);
    return NULL;
}

static void expect_error(uint64_t h, int64_t status, const char *part) {
    CHECK(status == -1 && strstr(last_error(h), part), "want error \"%s\", got %lld: %s", part, (long long)status,
          last_error(h));
}

static int32_t load(uint64_t h, const char *code) { return qjs_load_bundle(h, bytes(code), strlen(code)); }

static void test_errors(uint8_t *out) {
    CHECK(render(0, "x", "", 0, out, CAP) < 0 && qjs_load_bundle(0, bytes(""), 0) != 0, "null handle");
    CHECK(qjs_list_compositions(0, NULL, 0, out, CAP) < 0 && qjs_last_error(0, out, CAP) == 0, "null handle");
    qjs_free(0);

    uint64_t h = qjs_new();
    expect_error(h, render(h, "HelloMotion", "", 0, out, CAP), "No bundle is loaded");
    expect_error(h, load(h, "let = ;"), "SyntaxError");
    expect_error(h, load(h, "throw new Error('caf\xC3\xA9')"), "caf\xC3\xA9");
    CHECK(qjs_last_error(h, out, 11) == 10 && memcmp(out, "Error: caf", 10) == 0, "error cut inside UTF-8");
    expect_error(h, load(h, "1 + 1"), "Not a composition bundle");
    expect_error(h, load(h, "(function f() { f(); })()"), "RangeError");

    CHECK(qjs_load_bundle(h, bundle, bundle_len) == 0, "reload: %s", last_error(h));
    expect_error(h, render(h, "Nope", "", 0, out, CAP), "No composition \"Nope\"");
    expect_error(h, render(h, "HelloMotion", "", 150, out, CAP), "Frame 150 is outside");
    expect_error(h, render(h, "HelloMotion", "", -1, out, CAP), "Frame -1 is outside");
    expect_error(h, render(h, "HelloMotion", "{oops", 0, out, CAP), "SyntaxError");
    expect_error(h, render(h, "HelloMotion", "[1]", 0, out, CAP), "must be a JSON object");

    memset(out, 0xAA, 64);
    CHECK(render(h, "HelloMotion", "", 99, out, 64) == -(int64_t)hello[99].len, "needed size");
    CHECK(out[0] == 0xAA && strstr(last_error(h), "too small"), "small buffer: %s", last_error(h));
    expect_same(h, "HelloMotion", 99, &hello[99], out);
    CHECK(last_error(h)[0] == 0, "error not cleared by success");

    // Input props reach calculateMetadata().
    const char *props = "{\"durationInSeconds\":60}";
    CHECK(render(h, "SlidesCaptions", props, 1799, out, CAP) > 0, "props: %s", last_error(h));
    expect_error(h, render(h, "SlidesCaptions", props, 1800, out, CAP), "outside");
    expect_same(h, "SlidesCaptions", 299, &slides[299], out);
    qjs_free(h);
}

// Drives __sirNative directly to cover encodings the examples never produce.
static void test_encoding(uint8_t *out) {
    static const char code[] =
        "globalThis.__sirHost = { prepare() {}, list: () => '[]', render(f) {"
        "  const n = __sirNative, s = n.slots;"
        "  n.begin(64, 32); n.box(-1);"
        "  s[10] = f ? -0 : 0; s[11] = f ? -1e-60 : 0; s[12] = f ? 0 / 0 : NaN; s[33] = f ? -0 : 0;"
        "  s[40] = 1; for (let i = 0; i < 6; i++) s[64 + i] = f ? -0 : 0;"
        "  n.box(0);"
        "  s[34] = 0.25;" // slots of a pending element survive a text() call
        "  if (n.text(0, ' \\n ', 1, 0, 1, 1, 1) !== -1) throw new Error('blank text kept');"
        "  n.text(0, '  a \\n\\t b\\u00a0 \\ud800c ', 1, 0x11223344, 10, 700, 1.5);"
        "  n.text(0, ' x ', 0, 0, 1, 1, 1);"
        "  n.text(0, ' x ', 3, 0, 1, 1, 1);"
        "  n.text(0, '  ', 0, 0, 1, 1, 1);"
        "  n.box(0);"
        "} };";
    uint64_t h = qjs_new();
    CHECK(load(h, code) == 0, "encoding bundle: %s", last_error(h));
    size_t a = must_render(h, "any", 0, out);
    uint8_t *copy = malloc(a);
    memcpy(copy, out, a);
    size_t b = must_render(h, "any", 1, out);
    CHECK(a == b && memcmp(copy, out, a) == 0, "-0 or NaN not canonical");
    static Scene s;
    parse(out, b, &s);
    CHECK(s.count == 7 && s.w == 64 && s.h == 32, "encoding: %u nodes", s.count);
    CHECK(s.nodes[1].has_transform && s.nodes[1].m[0] == 0, "transform slot");
    CHECK(text_is(&s.nodes[2], "a b\xC2\xA0 \xEF\xBF\xBD" "c "), "whitespace or surrogates: %.*s",
          (int)s.nodes[2].text_len, s.nodes[2].str);
    CHECK(color_at(&s.nodes[2], 116) == 0x11223344 && u16(s.nodes[2].p + 124) == 700, "text style");
    CHECK(text_is(&s.nodes[3], " x ") && text_is(&s.nodes[4], "x") && text_is(&s.nodes[5], " "), "trim flags");
    CHECK(at(&s.nodes[2], OPACITY) == 1 && at(&s.nodes[6], OPACITY) == 0.25f, "slots around text()");
    free(copy);
    qjs_free(h);
}

// ---- Media, drawings and fonts ---------------------------------------------

#define CLIP "/tmp/test_qjs_bridge_clip.mp4"
#define SILENT "/tmp/test_qjs_bridge_silent.mp4"
#define TONE "/tmp/test_qjs_bridge_tone.wav"
static const char FILES[] = "{\"clip\":\"" CLIP "\",\"silent\":\"" SILENT "\",\"tone\":\"" TONE "\"}";

typedef struct {
    uint8_t data[1024];
    size_t len;
} Bytes;

static size_t open_box(Bytes *b, const char *type) {
    memcpy(b->data + b->len + 4, type, 4);
    b->len += 8;
    return b->len - 8;
}
static void close_box(Bytes *b, size_t start) {
    const uint32_t size = (uint32_t)(b->len - start);
    for (int i = 0; i < 4; i++) b->data[start + (size_t)i] = (uint8_t)(size >> (24 - 8 * i));
}
static void put_be32(Bytes *b, size_t at, uint32_t v) {
    for (int i = 0; i < 4; i++) b->data[at + (size_t)i] = (uint8_t)(v >> (24 - 8 * i));
}
static void put_track(Bytes *b, const char *kind) {
    size_t trak = open_box(b, "trak"), tkhd = open_box(b, "tkhd");
    if (kind[0] == 'v') {
        put_be32(b, b->len + 76, 320 << 16);
        put_be32(b, b->len + 80, 240 << 16);
    }
    b->len += 84;
    close_box(b, tkhd);
    size_t mdia = open_box(b, "mdia"), hdlr = open_box(b, "hdlr");
    memcpy(b->data + b->len + 8, kind, 4);
    b->len += 25;
    close_box(b, hdlr);
    close_box(b, mdia);
    close_box(b, trak);
}

static void write_file(const char *path, const void *data, size_t len) {
    FILE *file = fopen(path, "wb");
    CHECK(file && fwrite(data, 1, len, file) == len && fclose(file) == 0, "cannot write %s", path);
}

// Only what a header probe reads: no samples.
static void write_mp4(const char *path, bool sound) {
    Bytes b = {0};
    size_t box = open_box(&b, "ftyp");
    memcpy(b.data + b.len, "isom", 4);
    b.len += 8;
    close_box(&b, box);
    box = open_box(&b, "mdat");
    b.len += 5;
    close_box(&b, box);
    box = open_box(&b, "moov");
    size_t mvhd = open_box(&b, "mvhd");
    put_be32(&b, b.len + 12, 600);
    put_be32(&b, b.len + 16, 1200); // 2 s
    b.len += 100;
    close_box(&b, mvhd);
    if (sound) put_track(&b, "soun");
    put_track(&b, "vide");
    close_box(&b, box);
    write_file(path, b.data, b.len);
}

static void write_wav(const char *path) {
    static uint8_t b[44 + 8000]; // 0.5 s of 8 kHz mono, 16 bit
    memcpy(b, "RIFF\x64\x1f\0\0WAVEfmt \x10\0\0\0\1\0\1\0\x40\x1f\0\0\x80\x3e\0\0\2\0\x10\0data\x40\x1f\0\0", 44);
    write_file(path, b, sizeof b);
}

static bool path_is(const Node *n, const char *path) {
    return n->text_len == strlen(path) && memcmp(n->str, path, n->text_len) == 0;
}
static bool path_ends(const Node *n, const char *end) {
    const size_t len = strlen(end);
    return n->text_len > len && n->str[0] == '/' && memcmp(n->str + n->text_len - len, end, len) == 0;
}

static const Node *next_kind(const Scene *s, const Node *after, int kind) {
    for (const Node *n = after ? after + 1 : s->nodes; n < s->nodes + s->count; n++) {
        if (n->p[0] == kind) return n;
    }
    return NULL;
}

static void check_pictures(uint64_t h, uint8_t *out) {
    static Scene s;
    parse(out, must_render(h, "Pictures", 0, out), &s);
    const Node *a = next_kind(&s, NULL, 2), *b = next_kind(&s, a, 2), *c = next_kind(&s, b, 2);
    CHECK(a && b && c && !next_kind(&s, c, 2), "three images");
    CHECK(a->media[0] == 2 && path_ends(a, "/js/fixtures/media/public/pic.png"), "image: %.*s", (int)a->text_len, a->str);
    CHECK(a->p[12] == 1 && at(a, WIDTH) == 100 && a->p[13] == 0 && at(a, COL_GAP) == 40 && at(a, ROW_GAP) == 20 &&
              at(a, RADIUS) == 8 && at(a, OPACITY) == 0.5f,
          "image with an auto height");
    CHECK(b->media[0] == 0 && b->text_len == a->text_len && memcmp(a->str, b->str, a->text_len) == 0 &&
              at(b, WIDTH) == 10 && at(b, HEIGHT) == 30,
          "imported image with attributes");
    CHECK(c->media[0] == 3 && path_ends(c, "/public/missing.png"), "an image of known size is not opened");

    static const struct {
        const char *text;
        int family, italic, weight;
    } RUNS[] = {{"before", 0, 0, 400}, {"custom ", 1, 0, 700}, {"slanted", 1, 1, 700}, {"second", 2, 1, 400}, {"built in", 0, 0, 400}};
    const Node *n = NULL;
    for (size_t i = 0; i < sizeof RUNS / sizeof *RUNS; i++) {
        n = next_kind(&s, n, 1);
        CHECK(n && text_is(n, RUNS[i].text), "text %zu", i);
        CHECK(n->p[126] == RUNS[i].family && n->p[127] == RUNS[i].italic && u16(n->p + 124) == RUNS[i].weight,
              "\"%s\": family %d, style %d, weight %d", RUNS[i].text, n->p[126], n->p[127], u16(n->p + 124));
    }
}

static double video_time(const Node *n) {
    double t;
    memcpy(&t, n->media + 6, 8);
    return t;
}

static void check_players(uint64_t h, uint8_t *out) {
    static Scene s;
    for (int f = 0; f < 90; f++) {
        int64_t n = render(h, "Players", FILES, f, out, CAP);
        CHECK(n > 0, "Players %d: %s", f, last_error(h));
        parse(out, (size_t)n, &s);
        const Node *v = next_kind(&s, NULL, 3);
        if (f >= 10 && f < 40) {
            CHECK(v && path_is(v, CLIP) && v->media[0] == 2 && v->media[1] == 0 && f32(v->media + 2) == 0.5f, "frame %d: clip", f);
            near("clip time", f, video_time(v), (15 + f - 10) / 30.0);
            CHECK(at(v, WIDTH) == 160 && at(v, COL_GAP) == 320 && at(v, ROW_GAP) == 240, "clip size");
            v = next_kind(&s, v, 3);
            // Began 5 frames before its parent, and is cut after 20.
            if (f - 5 < 20) {
                CHECK(v && path_is(v, SILENT) && v->media[0] == 1, "frame %d: silent clip", f);
                near("silent time", f, video_time(v), (f - 5) / 30.0);
                v = next_kind(&s, v, 3);
            }
        }
        CHECK(v && path_is(v, CLIP) && v->media[1] == 1 && !next_kind(&s, v, 3), "frame %d: muted clip", f);
        near("fast time", f, video_time(v), fmin(2, 2 * f / 30.0)); // stops at the end
    }
}

static void check_json(uint64_t h, const char *what, int64_t n, const uint8_t *out, const char *want) {
    CHECK(n >= 0, "%s: %s", what, last_error(h));
    CHECK((size_t)n == strlen(want) && memcmp(out, want, (size_t)n) == 0, "%s:\n got %.*s\nwant %s", what, (int)n,
          (const char *)out, want);
}

static int64_t clips(uint64_t h, const char *id, const char *props, uint8_t *out, size_t cap) {
    return qjs_list_audio_clips(h, bytes(id), strlen(id), bytes(props), strlen(props), out, cap);
}

#define CLIP_JSON(path, start, trim, length, volume) \
    "{\"path\":\"" path "\",\"timelineStartSec\":" start ",\"sourceTrimStartSec\":" trim ",\"durationSec\":" length \
    ",\"volume\":" volume

static void check_audio(uint64_t h, uint8_t *out) {
    static const char players[] =
        "[" CLIP_JSON(CLIP, "0.333333", "0.5", "1", "0.5") "},"
        CLIP_JSON(TONE, "0.666667", "0.2", "0.133333", "0.25") "},"
        CLIP_JSON(TONE, "0.8", "0.333333", "0.266667", "1") "}]";
    check_json(h, "Players", clips(h, "Players", FILES, out, CAP), out, players);
    CHECK(clips(h, "Players", FILES, out, 8) == -(int64_t)strlen(players), "needed size");
    // 40 frames of a loop of 0.5 s; 12 frames of one of 5 frames; half speed; nothing while frozen.
    check_json(h, "Loops", clips(h, "Loops", FILES, out, CAP), out,
               "[" CLIP_JSON(TONE, "0", "0", "0.5", "1") "}," CLIP_JSON(CLIP, "0.2", "0.1", "0.166667", "1") "},"
               CLIP_JSON(CLIP, "0.366667", "0.1", "0.166667", "1") "}," CLIP_JSON(TONE, "0.5", "0", "0.5", "1") "},"
               CLIP_JSON(CLIP, "0.533333", "0.1", "0.066667", "1") "}," CLIP_JSON(TONE, "1", "0", "0.333333", "1") "},"
               CLIP_JSON(TONE, "1", "0", "0.333333", "1") ",\"playbackRate\":0.5}]");
    check_json(h, "Drawing", clips(h, "Drawing", "", out, CAP), out, "[]");
    expect_error(h, clips(h, "Nope", "", out, CAP), "No composition");
}

typedef struct {
    int tag;
    const uint8_t *p; // after the tag
} Command;

// Walks a DLR1 list as docs/MOTION_CANVAS_CONTRACT.md section 2 describes it.
static int parse_dlr(const Node *n, Command *c, int max) {
    const uint8_t *data = (const uint8_t *)n->str;
    CHECK(n->text_len >= 20 && memcmp(data, "DLR1\1\0\0\0", 8) == 0 && u32(data + 8) > 0 && u32(data + 12) > 0, "DLR1 header");
    const uint32_t count = u32(data + 16);
    CHECK(count <= (uint32_t)max, "%u commands", count);
    size_t o = 20;
    int depth = 0;
    for (uint32_t i = 0; i < count; i++) {
        CHECK(o < n->text_len, "command %u truncated", i);
        c[i].tag = data[o++];
        const uint8_t *p = c[i].p = data + o;
        size_t size = 0;
        switch (c[i].tag) {
        case 1: size = 37, depth++; break;
        case 2: depth--; break;
        case 4: size = 24; break;
        case 9: size = 45; break;
        case 10: size = 51 + 4u * p[50]; break;
        case 11: size = 40 + 4u * p[3] + 8u * u32(p + 36); break;
        case 12: size = 20, depth++; break;
        case 13: depth--; break;
        default: FAIL("command %u has tag %d", i, c[i].tag);
        }
        CHECK(depth >= 0 && n->text_len - o >= size, "command %u truncated or unbalanced", i);
        o += size;
    }
    CHECK(o == n->text_len && depth == 0, "DLR1 length or balance");
    return (int)count;
}

static void check_floats(const char *what, const uint8_t *p, int count, const double *want) {
    for (int i = 0; i < count; i++) near(what, i, f32(p + 4 * i), want[i]);
}
#define FLOATS(what, p, ...) \
    check_floats(what, p, (int)(sizeof((double[]){__VA_ARGS__}) / sizeof(double)), (const double[]){__VA_ARGS__})

static void check_drawing(uint64_t h, uint8_t *out) {
    static Scene s;
    parse(out, must_render(h, "Drawing", 0, out), &s);
    const Node *icon = next_kind(&s, NULL, 4), *shapes = next_kind(&s, icon, 4);
    CHECK(icon && shapes && !next_kind(&s, shapes, 4), "two drawings");
    Command c[32];

    FLOATS("view box", icon->media, 0, 0, 24, 24);
    CHECK(at(icon, WIDTH) == 48 && icon->p[13] == 0 && at(icon, COL_GAP) == at(icon, ROW_GAP), "icon size");
    CHECK(parse_dlr(icon, c, 32) == 8, "icon commands");
    static const int icon_tags[] = {12, 11, 10, 1, 4, 11, 2, 13};
    for (int i = 0; i < 8; i++) CHECK(c[i].tag == icon_tags[i], "icon command %d is %d", i, c[i].tag);
    FLOATS("clip", c[0].p, 0, 0, 24, 24, 0);
    // Both squares in one outline, joined by a bridge that encloses nothing.
    const uint8_t *p = c[1].p;
    CHECK(p[0] == 1 && u32(p + 4) == 0xff0000ff && u32(p + 8) == 0 && u32(p + 36) == 12, "compound path");
    FLOATS("compound", p + 40, 2, 2, 22, 2, 22, 22, 2, 22, 2, 2, 2, 2, 6, 6, 6, 18, 18, 18, 18, 6, 6, 6, 2, 2);
    FLOATS("circle", c[2].p, 12, 12, 3, 3, 0, 360);
    CHECK(f32(c[2].p + 26) == 2 && u32(c[2].p + 30) == 0x112233ff, "circle stroke in currentColor");
    CHECK(f32(c[3].p) == 0.5f && c[3].p[4] == 0, "group opacity");
    FLOATS("rect in a group", c[4].p, 12, 24, 6, 8, 0);
    CHECK(u32(c[4].p + 20) == 0x0000ffff, "rect color");
    p = c[5].p;
    CHECK(p[0] == 0 && p[1] == 1 && p[3] == 6 && f32(p + 12) == 4, "line flags and scaled width");
    FLOATS("dashes and line", p + 40, 2, 4, 6, 2, 4, 6, 10, 20, 12, 22);

    FLOATS("no view box", shapes->media, 0, 0, 0, 0);
    CHECK(parse_dlr(shapes, c, 32) == 9, "shape commands");
    static const int shape_tags[] = {4, 11, 1, 11, 2, 11, 1, 11, 2};
    for (int i = 0; i < 9; i++) CHECK(c[i].tag == shape_tags[i], "shape command %d is %d", i, c[i].tag);
    FLOATS("percentages", c[0].p, 0, 0, 100, 25, 5);
    CHECK(u32(c[0].p + 20) == 0x00000080, "opacity goes into a lone color");
    FLOATS("turned ellipse", c[1].p + 40, 50, 35);
    CHECK(f32(c[2].p) == 0.5f && c[2].p[4] == 0, "fill and stroke fade as one");
    CHECK(c[3].p[0] == 1 && u32(c[3].p + 4) == 0xff && u32(c[3].p + 8) == 0x00ff00ff && u32(c[3].p + 36) == 3, "polygon");
    // 20 long, offset 5: the dash ends after 15, and the gap lasts to the end.
    CHECK(c[5].p[0] == 0 && c[5].p[3] == 0 && u32(c[5].p + 36) == 3, "offset dash");
    FLOATS("offset dash", c[5].p + 40, 0, 0, 10, 0, 10, 5);
    CHECK(c[6].p[4] == 1, "a distorted stroke is transformed by a layer");
    FLOATS("distortion", c[6].p + 5, 0, 0, 0.5, 0, 0, 1, 0, 0);
    CHECK(f32(c[7].p + 12) == 2, "stroke at the size of the longer axis");
    const uint32_t points = u32(c[7].p + 36);
    CHECK(points > 20 && points < 400, "%u points in the curves", points);
    FLOATS("start of the curves", c[7].p + 40, 0, 0);
    FLOATS("end of the curves", c[7].p + 40 + 8 * (points - 1), 72, 0);
    double top = 0;
    for (uint32_t i = 0; i < points; i++) top = fmin(top, f32(c[7].p + 44 + 8 * i));
    CHECK(top > -10.01 && top < -9.9, "arc is %g high", top);
}

static void check_fonts(uint64_t h, uint8_t *out) {
    int64_t n = qjs_list_fonts(h, out, CAP);
    CHECK(n > 0, "fonts: %s", last_error(h));
    out[n] = 0;
    // Paths depend on where the repository is.
    static const char *const FACES[] = {
        "{\"familyId\":1,\"family\":\"My Font\",\"weight\":400,\"italic\":false,\"path\":\"/", "/public/fonts/My-Regular.ttf\"}",
        "{\"familyId\":1,\"family\":\"My Font\",\"weight\":700,\"italic\":true,\"path\":\"/", "/public/fonts/My-Italic.ttf\"}",
        "{\"familyId\":2,\"family\":\"Other\",\"weight\":400,\"italic\":false,", "/public/fonts/Other[wght].ttf\"}",
        "{\"familyId\":2,\"family\":\"Other\",\"weight\":500,", "{\"familyId\":2,\"family\":\"Other\",\"weight\":600,",
    };
    const char *text = (const char *)out;
    for (size_t i = 0; i < sizeof FACES / sizeof *FACES; i++) {
        text = strstr(text, FACES[i]);
        CHECK(text, "fonts: no %s in %s", FACES[i], (const char *)out);
        text += strlen(FACES[i]);
    }
    CHECK(!strstr((const char *)out, "Baseline") && !strstr(text, "familyId"), "fonts: %s", (const char *)out);
    CHECK(qjs_list_fonts(h, out, 3) == -n && strstr(last_error(h), "too small"), "fonts: needed size");
}

static void test_media(const char *path, uint8_t *out) {
    FILE *file = fopen(path, "rb");
    CHECK(file, "cannot open %s", path);
    uint8_t *code = malloc(4 << 20);
    const size_t len = fread(code, 1, 4 << 20, file);
    fclose(file);
    write_mp4(CLIP, true);
    write_mp4(SILENT, false);
    write_wav(TONE);

    uint64_t h = qjs_new();
    expect_error(h, qjs_list_fonts(h, out, CAP), "No bundle is loaded");
    CHECK(qjs_list_fonts(0, out, CAP) == -1 && clips(0, "x", "", out, CAP) == -1, "null handle");
    CHECK(qjs_load_bundle(h, code, len) == 0, "media bundle: %s", last_error(h));
    check_fonts(h, out);
    puts("ok   loadFont(): faces, family ids, weight ranges");
    check_pictures(h, out);
    puts("ok   images: static files, imports, natural sizes; text in custom fonts");
    check_players(h, out);
    puts("ok   videos: trims, rates, sequences, volume");
    check_audio(h, out);
    check_fonts(h, out);
    puts("ok   audio clips: sequences, trims, volume changes, loops, rates");
    check_drawing(h, out);
    puts("ok   inline SVG: shapes, curves, groups, dashes, holes");
    static const char *const CASES[][2] = {
        {"remote", "only local files are supported"}, {"missing", "cannot read the size of /nowhere/a.png"},
        {"text", "Unsupported element <text> inside <svg>"}, {"gradient", "Gradients and patterns are not supported"},
        {"path", "Bad SVG path data"}, {"font", "top level of a module"},
    };
    for (size_t i = 0; i < sizeof CASES / sizeof *CASES; i++) {
        char props[64];
        snprintf(props, sizeof props, "{\"kind\":\"%s\"}", CASES[i][0]);
        expect_error(h, render(h, "Case", props, 0, out, CAP), CASES[i][1]);
    }
    check_drawing(h, out); // an error inside <svg> leaves nothing behind
    puts("ok   media errors");

    // Damaged headers: any answer will do, but no crash.
    Bytes b;
    file = fopen(CLIP, "rb");
    CHECK(file, "cannot reopen " CLIP);
    b.len = fread(b.data, 1, sizeof b.data, file);
    fclose(file);
    for (size_t i = 0; i < b.len; i++) {
        const uint8_t was = b.data[i];
        b.data[i] = 0xff;
        write_file(CLIP, b.data, i % 2 ? b.len : i);
        b.data[i] = was;
        uint64_t fresh = qjs_new(); // sizes are remembered by path
        CHECK(qjs_load_bundle(fresh, code, len) == 0, "%s", last_error(fresh));
        render(fresh, "Players", FILES, 12, out, CAP);
        qjs_free(fresh);
    }
    puts("ok   damaged MP4 headers");
    qjs_free(h);
    free(code);
    remove(CLIP);
    remove(SILENT);
    remove(TONE);
}

static double time_frames(uint64_t h, const char *id, int count, uint8_t *out) {
    double start = now_ms();
    for (int f = 0; f < count; f++) must_render(h, id, f, out);
    double ms = now_ms() - start;
    printf("  %-19s %4d frames in %7.2f ms  (%.3f ms/frame, %.0f fps)\n", id, count, ms, ms / count,
           count * 1e3 / ms);
    return ms;
}

int main(int argc, char **argv) {
    const char *path = argc > 1 ? argv[1] : "/tmp/examples.bundle.js";
    FILE *file = fopen(path, "rb");
    CHECK(file, "cannot open %s", path);
    uint8_t *code = malloc(16 << 20);
    bundle_len = fread(code, 1, 16 << 20, file);
    bundle = code;
    fclose(file);
    uint8_t *out = malloc(CAP);

    double t0 = now_ms();
    uint64_t h = qjs_new();
    double t1 = now_ms();
    CHECK(h != 0 && qjs_load_bundle(h, bundle, bundle_len) == 0, "load: %s", last_error(h));
    double t2 = now_ms();

    int64_t n = qjs_list_compositions(h, NULL, 0, out, CAP);
    CHECK(n > 0, "list: %s", last_error(h));
#define COMP(id, frames) \
    "{\"id\":\"" id "\",\"width\":1920,\"height\":1080,\"fps\":30,\"durationInFrames\":" #frames "}"
    const char *want =
        "[" COMP("HelloMotion", 150) "," COMP("SlidesCaptions", 300) "," COMP("SlidesCaptionsLong", 5400) "," COMP("HgbLaunch", 1800) "," COMP("MediaOverlay", 300) "]";
    CHECK((size_t)n == strlen(want) && memcmp(out, want, (size_t)n) == 0, "list: %.*s", (int)n, (char *)out);
    CHECK(qjs_list_compositions(h, NULL, 0, out, 10) == -n, "list: needed size");
    printf("ok   compositions: %s\n", want);

    static Scene s;
    size_t largest = 0;
    for (int f = 0; f < 450; f++) {
        bool first = f < 150;
        Frame *frame = first ? &hello[f] : &slides[f - 150];
        frame->len = must_render(h, first ? "HelloMotion" : "SlidesCaptions", first ? f : f - 150, out);
        frame->data = malloc(frame->len);
        memcpy(frame->data, out, frame->len);
        if (frame->len > largest) largest = frame->len;
        parse(frame->data, frame->len, &s);
        if (first) check_hello(&s, f);
        else check_slides(&s, f - 150, 3);
    }
    printf("ok   HelloMotion: 150 frames match (last: 29 nodes, %zu bytes)\n", hello[149].len);
    printf("ok   SlidesCaptions: 300 frames match (largest frame overall: %zu bytes)\n", largest);

    for (int slide = 0; slide < 300; slide += 100) {
        const Frame *hold = &slides[slide + 48];
        for (int f = slide + 49; f < slide + 100; f++) {
            CHECK(slides[f].len == hold->len && memcmp(slides[f].data, hold->data, hold->len) == 0,
                  "frame %d differs from %d", f, slide + 48);
        }
        const Frame *before = &slides[slide + 47];
        CHECK(before->len != hold->len || memcmp(before->data, hold->data, hold->len) != 0,
              "frame %d should still be moving", slide + 47);
        printf("ok   frames %d..%d are byte-identical (%zu bytes)\n", slide + 48, slide + 99, hold->len);
    }
    for (int f = 0; f < 5400; f += 61) {
        parse(out, must_render(h, "SlidesCaptionsLong", f, out), &s);
        check_slides(&s, f, 54);
    }
    puts("ok   SlidesCaptionsLong: sampled frames match");
    // FNV-1a over all frames, as v0.1 rendered them.
    uint64_t hash = 14695981039346656037u;
    for (int f = 0; f < 1800; f++) {
        const size_t len = must_render(h, "HgbLaunch", f, out);
        parse(out, len, &s);
        for (size_t i = 0; i < len; i++) hash = (hash ^ out[i]) * 1099511628211u;
    }
    CHECK(hash == HGB_LAUNCH_HASH, "HgbLaunch changed: %llx", (unsigned long long)hash);
    puts("ok   HgbLaunch: 1800 frames are what v0.1 rendered");
    check_json(h, "example fonts", qjs_list_fonts(h, out, CAP), out, "[]");
    check_json(h, "example audio", clips(h, "HgbLaunch", "", out, CAP), out, "[]");
    puts("ok   examples: no custom fonts, no audio");
    qjs_free(h);

    pthread_t threads[8];
    for (int i = 0; i < 8; i++) {
        CHECK(pthread_create(&threads[i], NULL, worker, (void *)(intptr_t)i) == 0, "pthread_create");
    }
    for (int i = 0; i < 8; i++) pthread_join(threads[i], NULL);
    puts("ok   8 threads with their own handles, frames out of order: identical output");

    test_errors(out);
    puts("ok   errors, small buffers, input props");
    test_encoding(out);
    puts("ok   -0/NaN canonicalization, whitespace, surrogates");

    test_media(argc > 2 ? argv[2] : "/tmp/media.bundle.js", out);

    h = open_bundle();
    printf("timing: qjs_new %.2f ms, qjs_load_bundle %.2f ms (%zu bytes)\n", t1 - t0, t2 - t1, bundle_len);
    time_frames(h, "HelloMotion", 150, out);
    time_frames(h, "SlidesCaptions", 300, out);
    time_frames(h, "SlidesCaptionsLong", 5400, out);
    qjs_free(h);

    for (int f = 0; f < 150; f++) free(hello[f].data);
    for (int f = 0; f < 300; f++) free(slides[f].data);
    free(out);
    free(code);
    puts("PASS");
    return 0;
}
