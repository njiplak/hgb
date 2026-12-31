// Standalone test for qjs_bridge: decodes every frame of the example
// compositions with an independent SIR1 parser and checks it against expected
// values derived from the composition sources.
//
//   bun js/bundle.mjs examples/src/index.ts /tmp/examples.bundle.js
//   clang -O2 -Wall -Wextra csrc/qjs_bridge.c csrc/test_qjs_bridge.c \
//     vendor/quickjs/{quickjs,libregexp,libunicode,dtoa}.c -o /tmp/test_qjs_bridge
//   /tmp/test_qjs_bridge [bundle.js]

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
    const char *str;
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
        static const uint8_t max[8] = {1, 1, 3, 1, 1, 3, 3, 1};
        for (int k = 0; k < 8; k++) CHECK(p[k] <= max[k], "node %u: enum byte %d = %d", i, k, p[k]);
        for (int k = 12; k < 15; k++) CHECK(p[k] <= 2, "node %u: unit byte %d", i, k);
        n->text = p[0] == 1;
        n->parent = (int32_t)u32(p + 8);
        // Preorder: the parent is the previous node or one of its ancestors.
        if (i == 0) CHECK(n->parent == -1, "root has a parent");
        else {
            int a = (int)i - 1;
            while (a >= 0 && a != n->parent) a = s->nodes[a].parent;
            CHECK(a >= 0 && !s->nodes[a].text, "node %u: parent %d breaks preorder", i, n->parent);
        }
        for (int k = 16; k < 132; k += 4) {
            if (k != 96 && k != 104 && k != 116 && k != 124) {
                float v = at(n, k);
                CHECK(v == v || (k >= MAX_WIDTH && k < GROW), "node %u: NaN at offset %d", i, k);
            }
        }
        CHECK(at(n, OPACITY) >= 0 && at(n, OPACITY) <= 1, "node %u: opacity", i);
        CHECK(u16(p + 126) == 0 && (p[15] & 0x0C) == 0, "node %u: reserved bits", i);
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
        "[" COMP("HelloMotion", 150) "," COMP("SlidesCaptions", 300) "," COMP("SlidesCaptionsLong", 5400) "]";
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
