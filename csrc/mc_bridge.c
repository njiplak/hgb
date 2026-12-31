// See mc_bridge.h. The JS side (js/mc/) plays the scenes and draws through
// __mcNative, whose functions append DLR1 commands to a buffer. Text is
// measured with CoreText by __mc_measure_text() and __mc_font_metrics().
#include "mc_bridge.h"

#include <CoreFoundation/CoreFoundation.h>
#include <CoreText/CoreText.h>
#include <float.h>
#include <math.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../vendor/quickjs/quickjs.h"

enum {
    HEADER_SIZE = 20,
    MAX_POINTS = 65536, // per path
    MAX_DASHES = 255,
    MAX_STOPS = 255,
    FAMILY_COUNT = 3,
    MAX_FACES = 64,
    MAX_OPTICAL = 128, // optical sizes, in whole pixels
    CACHE_SLOTS = 1 << 15, // power of two
};

// Fonts are measured at this size, and advances scaled from there.
static const double MEASURE_SIZE = 100;

typedef struct {
    uint8_t *data;
    size_t len, cap;
} Buf;

typedef struct {
    uint8_t family, italic;
    uint16_t weight;
    CTFontRef font;
    // Variable fonts with optical sizes: the range, and the instances made so far.
    int optical_min, optical_max;
    CTFontRef *optical;
} Face;

// Advance width of a string in one face (and optical size), at MEASURE_SIZE.
typedef struct {
    char *text; // NULL when the slot is free
    size_t len;
    uint64_t hash;
    int face;
    double width;
} Advance;

typedef struct {
    JSRuntime *rt;
    JSContext *ctx;
    JSValue list, describe, render, reset; // functions of __mcHost
    Buf out;
    uint32_t cmd_count;
    bool oom;
    double points[2 * MAX_POINTS];
    double dashes[MAX_DASHES + 1];
    Face faces[MAX_FACES + 1]; // the last one is the system font, created on demand
    int face_count;
    Advance *advances;
    size_t advance_count;
    Buf error;
} Bridge;

static Bridge *bridge_of(uint64_t handle) { return (Bridge *)(uintptr_t)handle; }

// ---- Buffers and errors ----------------------------------------------------

static bool buf_reserve(Buf *b, size_t extra) {
    if (extra <= b->cap - b->len) return true;
    if (extra > SIZE_MAX / 2 - b->len) return false;
    size_t cap = b->cap ? b->cap : 4096;
    while (cap < b->len + extra) cap *= 2;
    uint8_t *data = realloc(b->data, cap);
    if (!data) return false;
    b->data = data;
    b->cap = cap;
    return true;
}

static bool buf_append(Buf *b, const void *data, size_t len) {
    if (!buf_reserve(b, len)) return false;
    if (len) memcpy(b->data + b->len, data, len);
    b->len += len;
    return true;
}

static void set_error(Bridge *b, const char *message) {
    b->error.len = 0;
    buf_append(&b->error, message, strlen(message));
}

static void append_js_string(Bridge *b, JSValueConst value) {
    size_t len;
    const char *text = JS_ToCStringLen(b->ctx, &len, value);
    if (text) {
        buf_append(&b->error, text, len);
        JS_FreeCString(b->ctx, text);
    } else {
        JS_FreeValue(b->ctx, JS_GetException(b->ctx));
    }
}

static void set_js_error(Bridge *b) {
    JSContext *ctx = b->ctx;
    JSValue exception = JS_GetException(ctx);
    b->error.len = 0;
    append_js_string(b, exception);
    if (JS_IsError(exception)) {
        JSValue stack = JS_GetPropertyStr(ctx, exception, "stack");
        if (JS_IsException(stack)) {
            JS_FreeValue(ctx, JS_GetException(ctx));
        } else if (JS_IsString(stack)) {
            buf_append(&b->error, "\n", 1);
            append_js_string(b, stack);
        }
        JS_FreeValue(ctx, stack);
    }
    JS_FreeValue(ctx, exception);
    if (b->error.len == 0) set_error(b, "Unknown JavaScript error");
}

// ---- DLR1 encoding ---------------------------------------------------------

static uint8_t *put_u16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    return p + 2;
}

static uint8_t *put_u32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
    return p + 4;
}

// Equal values must have equal bytes: one NaN, no negative zero (including
// doubles that only become -0 when narrowed).
static uint8_t *put_f32(uint8_t *p, double v) {
    uint32_t bits;
    if (v != v) {
        bits = 0x7fc00000u;
    } else {
        float f = v > FLT_MAX ? FLT_MAX : v < -FLT_MAX ? -FLT_MAX : (float)v;
        memcpy(&bits, &f, 4);
        if (bits == 0x80000000u) bits = 0;
    }
    return put_u32(p, bits);
}

static uint32_t to_uint(double v, uint32_t max) {
    if (!(v > 0)) return 0;
    return v >= max ? max : (uint32_t)v;
}

// Starts a command: returns where its fields go, with room for `size` bytes.
static uint8_t *command(Bridge *b, uint8_t tag, size_t size) {
    if (!buf_reserve(&b->out, size + 1)) {
        b->oom = true;
        return NULL;
    }
    uint8_t *p = b->out.data + b->out.len;
    *p = tag;
    b->cmd_count++;
    return p + 1;
}

static void finish(Bridge *b, const uint8_t *end) { b->out.len = (size_t)(end - b->out.data); }

// Fields of the commands as they are passed from JS: f32, u8, u16 or color.
static uint8_t *put_fields(uint8_t *p, const char *types, const double *v) {
    for (; *types; types++, v++) {
        switch (*types) {
        case 'f': p = put_f32(p, *v); break;
        case 'c': p = put_u32(p, to_uint(*v, UINT32_MAX)); break;
        case 'h': p = put_u16(p, (uint16_t)to_uint(*v, UINT16_MAX)); break;
        case 'b': *p++ = (uint8_t)to_uint(*v, UINT8_MAX); break;
        }
    }
    return p;
}

enum { MAX_FIELDS = 16 };

static bool read_numbers(JSContext *ctx, JSValueConst *argv, int count, double *out) {
    for (int i = 0; i < count; i++) {
        if (JS_ToFloat64(ctx, &out[i], argv[i])) return false;
    }
    return true;
}

// ---- __mcNative ------------------------------------------------------------

#define NATIVE(name) static JSValue name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)

NATIVE(native_begin) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    double size[2];
    if (!read_numbers(ctx, argv, 2, size)) return JS_EXCEPTION;
    b->out.len = 0;
    b->cmd_count = 0;
    b->oom = false;
    if (!buf_reserve(&b->out, HEADER_SIZE)) return JS_ThrowOutOfMemory(ctx);
    uint8_t *p = b->out.data;
    memcpy(p, "DLR1", 4);
    p = put_u16(p + 4, 1);
    p = put_u16(p, 0);
    p = put_u32(p, to_uint(size[0], UINT32_MAX));
    p = put_u32(p, to_uint(size[1], UINT32_MAX));
    put_u32(p, 0); // cmd_count, filled in by mc_render_frame()
    b->out.len = HEADER_SIZE;
    return JS_UNDEFINED;
}

// Commands that are a fixed list of numbers; `magic` is the tag.
static const char *const FIXED[16] = {
    [1] = "fbffffffff", [2] = "",      [3] = "fffffffffc", [4] = "fffffc",  [6] = "ffffffc",
    [9] = "ffffffbcfffc", [12] = "fffff", [13] = "",       [14] = "f",      [15] = "",
};

static JSValue native_fixed(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv, int magic) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    const char *types = FIXED[magic];
    double v[MAX_FIELDS];
    if (!read_numbers(ctx, argv, (int)strlen(types), v)) return JS_EXCEPTION;
    uint8_t *p = command(b, (uint8_t)magic, 4 * MAX_FIELDS);
    if (p) finish(b, put_fields(p, types, v));
    return JS_UNDEFINED;
}

// Gradients: fixed fields, then an array of [offset, color, ...].
static JSValue native_gradient(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv, int magic) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    const char *types = magic == 5 ? "ffffff" : "fffffbffffff";
    const int fields = (int)strlen(types);
    double v[MAX_FIELDS];
    int64_t len;
    if (!read_numbers(ctx, argv, fields, v) || JS_GetLength(ctx, argv[fields], &len)) return JS_EXCEPTION;
    const uint32_t stops = len / 2 > MAX_STOPS ? MAX_STOPS : (uint32_t)(len / 2);
    uint8_t *p = command(b, (uint8_t)magic, 4 * MAX_FIELDS + 1 + 8 * stops);
    if (!p) return JS_UNDEFINED;
    p = put_fields(p, types, v);
    *p++ = (uint8_t)stops;
    for (uint32_t i = 0; i < 2 * stops; i++) {
        double value;
        JSValue item = JS_GetPropertyUint32(ctx, argv[fields], i);
        int failed = JS_ToFloat64(ctx, &value, item);
        JS_FreeValue(ctx, item);
        if (failed) return JS_EXCEPTION;
        p = i % 2 ? put_u32(p, to_uint(value, UINT32_MAX)) : put_f32(p, value);
    }
    finish(b, p);
    return JS_UNDEFINED;
}

// circleStroke(fields..., dashCount), with the pattern in `dashes`.
NATIVE(native_circle_stroke) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    double v[15];
    if (!read_numbers(ctx, argv, 15, v)) return JS_EXCEPTION;
    const uint32_t dashes = to_uint(v[14], MAX_DASHES);
    uint8_t *p = command(b, 10, 64 + 4 * dashes);
    if (!p) return JS_UNDEFINED;
    p = put_fields(p, "ffffffbbfcfffcb", v);
    for (uint32_t i = 0; i < dashes; i++) p = put_f32(p, b->dashes[i]);
    finish(b, p);
    return JS_UNDEFINED;
}

// path(fields..., pointCount), with `points` and `dashes` filled in.
NATIVE(native_path) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    double v[13];
    if (!read_numbers(ctx, argv, 13, v)) return JS_EXCEPTION;
    const uint32_t dashes = to_uint(v[3], MAX_DASHES), points = to_uint(v[12], MAX_POINTS);
    uint8_t *p = command(b, 11, 64 + 4 * dashes + 8 * (size_t)points);
    if (!p) return JS_UNDEFINED;
    p = put_fields(p, "bbbbccfffffc", v);
    p = put_u32(p, points);
    for (uint32_t i = 0; i < dashes; i++) p = put_f32(p, b->dashes[i]);
    for (uint32_t i = 0; i < 2 * points; i++) p = put_f32(p, b->points[i]);
    finish(b, p);
    return JS_UNDEFINED;
}

// Copies UTF-8 text. QuickJS encodes lone surrogates as ED A0..BF xx, which is
// not valid UTF-8; they become U+FFFD, which is just as long.
static uint8_t *put_text(uint8_t *p, const char *text, size_t len) {
    const uint8_t *in = (const uint8_t *)text;
    for (size_t i = 0; i < len; i++) {
        if (in[i] == 0xED && i + 2 < len && in[i + 1] >= 0xA0) {
            *p++ = 0xEF;
            *p++ = 0xBF;
            *p++ = 0xBD;
            i += 2;
        } else {
            *p++ = in[i];
        }
    }
    return p;
}

NATIVE(native_text) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    double v[15];
    if (!read_numbers(ctx, argv, 15, v)) return JS_EXCEPTION;
    size_t len;
    const char *text = JS_ToCStringLen(ctx, &len, argv[15]);
    if (!text) return JS_EXCEPTION;
    uint8_t *p = len <= UINT32_MAX ? command(b, 7, 64 + len) : NULL;
    if (p) {
        p = put_fields(p, "ffffbbhccfbfffc", v);
        p = put_u32(p, (uint32_t)len);
        finish(b, put_text(p, text, len));
    }
    JS_FreeCString(ctx, text);
    return JS_UNDEFINED;
}

// ---- Fonts -----------------------------------------------------------------

static void clear_advances(Bridge *b) {
    if (b->advances) {
        for (size_t i = 0; i < CACHE_SLOTS; i++) free(b->advances[i].text);
        memset(b->advances, 0, CACHE_SLOTS * sizeof *b->advances);
    }
    b->advance_count = 0;
}

// The registered face closest in weight, the heavier one of two that are equally
// close. Falls back to upright, then to Sans, then to the system font.
static int find_face(Bridge *b, uint32_t family, uint32_t italic, uint32_t weight) {
    for (int attempt = 0; attempt < 4; attempt++) {
        int best = -1, best_distance = 0;
        for (int i = 0; i < b->face_count; i++) {
            const Face *f = &b->faces[i];
            if (f->family != family || f->italic != italic) continue;
            int distance = abs((int)f->weight - (int)weight);
            if (best < 0 || distance < best_distance ||
                (distance == best_distance && f->weight > b->faces[best].weight)) {
                best = i;
                best_distance = distance;
            }
        }
        if (best >= 0) return best;
        if (italic) {
            italic = 0;
        } else if (family != 0) {
            family = 0;
        } else {
            break;
        }
    }
    if (!b->faces[MAX_FACES].font) {
        b->faces[MAX_FACES].font = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, MEASURE_SIZE, NULL);
    }
    return MAX_FACES;
}

enum { AXIS_WEIGHT = 0x77676874, AXIS_OPTICAL = 0x6f70737a };

// Finds an axis of a variable font.
static bool axis_range(CTFontRef font, int64_t tag, double *low, double *high) {
    CFArrayRef axes = CTFontCopyVariationAxes(font);
    if (!axes) return false;
    bool found = false;
    for (CFIndex i = 0; i < CFArrayGetCount(axes) && !found; i++) {
        CFDictionaryRef axis = CFArrayGetValueAtIndex(axes, i);
        CFNumberRef id = CFDictionaryGetValue(axis, kCTFontVariationAxisIdentifierKey);
        CFNumberRef min = CFDictionaryGetValue(axis, kCTFontVariationAxisMinimumValueKey);
        CFNumberRef max = CFDictionaryGetValue(axis, kCTFontVariationAxisMaximumValueKey);
        int64_t value = 0;
        found = id && min && max && CFNumberGetValue(id, kCFNumberSInt64Type, &value) && value == tag &&
                CFNumberGetValue(min, kCFNumberDoubleType, low) && CFNumberGetValue(max, kCFNumberDoubleType, high);
    }
    CFRelease(axes);
    return found;
}

// The font at a weight and optical size, for the axes that it has (optical < 0: it has none).
static CTFontRef create_instance(CTFontRef font, double weight, double optical) {
    const int64_t tags[] = {AXIS_WEIGHT, AXIS_OPTICAL};
    const double values[] = {weight, optical};
    CTFontRef result = NULL;
    CFMutableDictionaryRef variation =
        CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    for (int i = 0; variation && i < 2; i++) {
        if (values[i] < 0) continue;
        CFNumberRef tag = CFNumberCreate(NULL, kCFNumberSInt64Type, &tags[i]);
        CFNumberRef value = CFNumberCreate(NULL, kCFNumberDoubleType, &values[i]);
        if (tag && value) CFDictionarySetValue(variation, tag, value);
        if (tag) CFRelease(tag);
        if (value) CFRelease(value);
    }
    if (variation) {
        const void *keys[] = {kCTFontVariationAttribute}, *attributes[] = {variation};
        CFDictionaryRef wanted = CFDictionaryCreate(NULL, keys, attributes, 1, &kCFTypeDictionaryKeyCallBacks,
                                                    &kCFTypeDictionaryValueCallBacks);
        CTFontDescriptorRef descriptor = wanted ? CTFontDescriptorCreateWithAttributes(wanted) : NULL;
        if (descriptor) result = CTFontCreateCopyWithAttributes(font, MEASURE_SIZE, NULL, descriptor);
        if (descriptor) CFRelease(descriptor);
        if (wanted) CFRelease(wanted);
        CFRelease(variation);
    }
    return result;
}

static void release_face(Face *f) {
    for (int i = 0; f->optical && i < MAX_OPTICAL; i++) {
        if (f->optical[i]) CFRelease(f->optical[i]);
    }
    free(f->optical);
    if (f->font) CFRelease(f->font);
    *f = (Face){0};
}

// Optical sizes follow the font size in whole pixels, as in pkg/raster; 0 without the axis.
static int optical_size(const Face *f, double size) {
    if (!f->optical) return 0;
    double rounded = floor(size + 0.5);
    return rounded < f->optical_min ? f->optical_min : rounded > f->optical_max ? f->optical_max : (int)rounded;
}

static CTFontRef sized_font(Face *f, int optical) {
    if (!f->optical) return f->font;
    if (!f->optical[optical]) f->optical[optical] = create_instance(f->font, f->weight, optical);
    return f->optical[optical] ? f->optical[optical] : f->font;
}

static bool has_glyphs(CTFontRef font, CFStringRef string) {
    CFIndex n = CFStringGetLength(string);
    UniChar stack[256], *chars = n <= 128 ? stack : malloc((size_t)n * 2 * sizeof *chars);
    if (!chars) return true;
    CFStringGetCharacters(string, CFRangeMake(0, n), chars);
    bool all = CTFontGetGlyphsForCharacters(font, chars, (CGGlyph *)chars + n, n);
    if (chars != stack) free(chars);
    return all;
}

static bool measure(CTFontRef font, const char *text, size_t len, double *width) {
    CFStringRef string = CFStringCreateWithBytes(NULL, (const UInt8 *)text, (CFIndex)len, kCFStringEncodingUTF8, false);
    if (!string) return false;
    if (!has_glyphs(font, string)) {
        // Like browsers, take characters apart (a crossed-out equals sign, say) before trying other fonts.
        CFMutableStringRef parts = CFStringCreateMutableCopy(NULL, 0, string);
        if (parts) CFStringNormalize(parts, kCFStringNormalizationFormD);
        if (parts && has_glyphs(font, parts)) {
            CFRelease(string);
            string = parts;
        } else if (parts) {
            CFRelease(parts);
        }
    }
    bool ok = false;
    const void *keys[] = {kCTFontAttributeName}, *values[] = {font};
    CFDictionaryRef attributes = CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks,
                                                    &kCFTypeDictionaryValueCallBacks);
    CFAttributedStringRef styled = attributes ? CFAttributedStringCreate(NULL, string, attributes) : NULL;
    CTLineRef line = styled ? CTLineCreateWithAttributedString(styled) : NULL;
    if (line) {
        *width = CTLineGetTypographicBounds(line, NULL, NULL, NULL);
        ok = true;
        CFRelease(line);
    }
    if (styled) CFRelease(styled);
    if (attributes) CFRelease(attributes);
    CFRelease(string);
    return ok;
}

static bool advance_of(Bridge *b, int index, double size, const char *text, size_t len, double *width) {
    const int optical = optical_size(&b->faces[index], size), face = index * MAX_OPTICAL + optical;
    uint64_t hash = 1469598103934665603u ^ (uint64_t)face;
    for (size_t i = 0; i < len; i++) hash = (hash ^ (uint8_t)text[i]) * 1099511628211u;
    if (!b->advances && !(b->advances = calloc(CACHE_SLOTS, sizeof *b->advances))) return false;
    if (b->advance_count > CACHE_SLOTS / 2) clear_advances(b);
    size_t at = (hash ^ (hash >> 32)) & (CACHE_SLOTS - 1);
    for (; b->advances[at].text; at = (at + 1) & (CACHE_SLOTS - 1)) {
        const Advance *a = &b->advances[at];
        if (a->hash == hash && a->face == face && a->len == len && memcmp(a->text, text, len) == 0) {
            *width = a->width;
            return true;
        }
    }
    char *copy = malloc(len + 1);
    if (!copy) return false;
    put_text((uint8_t *)copy, text, len);
    if (!measure(sized_font(&b->faces[index], optical), copy, len, width)) {
        free(copy);
        return false;
    }
    memcpy(copy, text, len); // the key is the text as JS passed it
    b->advances[at] = (Advance){copy, len, hash, face, *width};
    b->advance_count++;
    return true;
}

// __mc_measure_text(text, family, italic, weight, size): advance width in pixels.
NATIVE(mc_measure_text) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    double v[4], width = 0;
    if (!read_numbers(ctx, argv + 1, 4, v)) return JS_EXCEPTION;
    size_t len;
    const char *text = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!text) return JS_EXCEPTION;
    int face = find_face(b, to_uint(v[0], FAMILY_COUNT - 1), v[1] != 0, to_uint(v[2], 1000));
    bool ok = b->faces[face].font && advance_of(b, face, v[3], text, len, &width);
    JS_FreeCString(ctx, text);
    if (!ok) return JS_ThrowInternalError(ctx, "Could not measure text");
    return JS_NewFloat64(ctx, width * v[3] / MEASURE_SIZE);
}

// __mc_font_metrics(family, italic, weight): [ascent, descent] per unit of size.
NATIVE(mc_font_metrics) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    double v[3];
    if (!read_numbers(ctx, argv, 3, v)) return JS_EXCEPTION;
    CTFontRef font = b->faces[find_face(b, to_uint(v[0], FAMILY_COUNT - 1), v[1] != 0, to_uint(v[2], 1000))].font;
    if (!font) return JS_ThrowInternalError(ctx, "No font is available");
    JSValue result = JS_NewArray(ctx);
    if (JS_IsException(result)) return result;
    if (JS_SetPropertyUint32(ctx, result, 0, JS_NewFloat64(ctx, CTFontGetAscent(font) / MEASURE_SIZE)) < 0 ||
        JS_SetPropertyUint32(ctx, result, 1, JS_NewFloat64(ctx, CTFontGetDescent(font) / MEASURE_SIZE)) < 0) {
        JS_FreeValue(ctx, result);
        return JS_EXCEPTION;
    }
    return result;
}

// ---- Setup -----------------------------------------------------------------

// console.*: one line on stderr, keeping stdout for the host program.
NATIVE(console_log) {
    (void)self;
    Buf line = {0};
    for (int i = 0; i < argc; i++) {
        size_t len;
        const char *text = JS_ToCStringLen(ctx, &len, argv[i]);
        if (!text) {
            free(line.data);
            return JS_EXCEPTION;
        }
        if (i > 0) buf_append(&line, " ", 1);
        buf_append(&line, text, len);
        JS_FreeCString(ctx, text);
    }
    buf_append(&line, "\n", 1);
    if (line.data) fwrite(line.data, 1, line.len, stderr);
    free(line.data);
    return JS_UNDEFINED;
}

static bool add_function(JSContext *ctx, JSValueConst object, const char *name, JSCFunction *fn, int argc) {
    return JS_SetPropertyStr(ctx, object, name, JS_NewCFunction(ctx, fn, name, argc)) >= 0;
}

static bool add_command(JSContext *ctx, JSValueConst object, const char *name, JSCFunctionMagic *fn, int argc, int tag) {
    JSValue value = JS_NewCFunctionMagic(ctx, fn, name, argc, JS_CFUNC_generic_magic, tag);
    return JS_SetPropertyStr(ctx, object, name, value) >= 0;
}

// A Float64Array over memory of the Bridge, which outlives the runtime.
static bool add_view(JSContext *ctx, JSValueConst object, const char *name, double *data, size_t size) {
    JSValue buffer = JS_NewArrayBuffer(ctx, (uint8_t *)data, size, 0, NULL, NULL, false);
    if (JS_IsException(buffer)) return false;
    JSValue view = JS_NewTypedArray(ctx, 1, (JSValueConst *)&buffer, JS_TYPED_ARRAY_FLOAT64);
    JS_FreeValue(ctx, buffer);
    return !JS_IsException(view) && JS_SetPropertyStr(ctx, object, name, view) >= 0;
}

static bool install_globals(Bridge *b) {
    JSContext *ctx = b->ctx;
    JSValue global = JS_GetGlobalObject(ctx), native = JS_NewObject(ctx), console = JS_NewObject(ctx);
    bool ok = !JS_IsException(native) && !JS_IsException(console) &&
              add_view(ctx, native, "points", b->points, sizeof b->points) &&
              add_view(ctx, native, "dashes", b->dashes, sizeof b->dashes) &&
              add_function(ctx, native, "begin", native_begin, 2) &&
              add_command(ctx, native, "pushLayer", native_fixed, 10, 1) &&
              add_command(ctx, native, "popLayer", native_fixed, 0, 2) &&
              add_command(ctx, native, "boxShadow", native_fixed, 10, 3) &&
              add_command(ctx, native, "fillRect", native_fixed, 6, 4) &&
              add_command(ctx, native, "linearGradient", native_gradient, 7, 5) &&
              add_command(ctx, native, "strokeRect", native_fixed, 7, 6) &&
              add_function(ctx, native, "text", native_text, 16) &&
              add_command(ctx, native, "radialGradient", native_gradient, 13, 8) &&
              add_command(ctx, native, "circleFill", native_fixed, 12, 9) &&
              add_function(ctx, native, "circleStroke", native_circle_stroke, 15) &&
              add_function(ctx, native, "path", native_path, 13) &&
              add_command(ctx, native, "pushClip", native_fixed, 5, 12) &&
              add_command(ctx, native, "popClip", native_fixed, 0, 13) &&
              add_command(ctx, native, "pushBlur", native_fixed, 1, 14) &&
              add_command(ctx, native, "popBlur", native_fixed, 0, 15) &&
              add_function(ctx, console, "log", console_log, 0) &&
              add_function(ctx, console, "info", console_log, 0) &&
              add_function(ctx, console, "debug", console_log, 0) &&
              add_function(ctx, console, "warn", console_log, 0) &&
              add_function(ctx, console, "error", console_log, 0) &&
              add_function(ctx, global, "__mc_measure_text", mc_measure_text, 5) &&
              add_function(ctx, global, "__mc_font_metrics", mc_font_metrics, 3) &&
              JS_SetPropertyStr(ctx, global, "__mcNative", JS_DupValue(ctx, native)) >= 0 &&
              JS_SetPropertyStr(ctx, global, "console", JS_DupValue(ctx, console)) >= 0;
    JS_FreeValue(ctx, console);
    JS_FreeValue(ctx, native);
    JS_FreeValue(ctx, global);
    return ok;
}

// Sizes QuickJS's stack limit for the calling thread: handles may move between
// threads, and secondary threads on macOS only have 512 KiB.
static void enter_thread(Bridge *b) {
    enum { MARGIN = 96 * 1024, FALLBACK = 256 * 1024, LIMIT = 4 * 1024 * 1024 };
    pthread_t self = pthread_self();
    uintptr_t high = (uintptr_t)pthread_get_stackaddr_np(self);
    uintptr_t low = high - pthread_get_stacksize_np(self);
    uintptr_t sp = (uintptr_t)__builtin_frame_address(0);
    size_t size = FALLBACK; // also used on stacks pthread does not know about
    if (sp > low && sp <= high) {
        size_t left = sp - low;
        size = left > 2 * MARGIN ? left - MARGIN : left / 2;
        if (size > LIMIT) size = LIMIT;
    }
    JS_UpdateStackTop(b->rt);
    JS_SetMaxStackSize(b->rt, size);
}

static bool drain_jobs(Bridge *b) {
    JSContext *ctx;
    int status;
    while ((status = JS_ExecutePendingJob(b->rt, &ctx)) > 0) {
    }
    if (status < 0) set_js_error(b);
    return status == 0;
}

static void free_host(Bridge *b) {
    JS_FreeValue(b->ctx, b->list);
    JS_FreeValue(b->ctx, b->describe);
    JS_FreeValue(b->ctx, b->render);
    JS_FreeValue(b->ctx, b->reset);
    b->list = b->describe = b->render = b->reset = JS_UNDEFINED;
}

static bool has_bundle(Bridge *b) {
    if (!JS_IsUndefined(b->render)) return true;
    set_error(b, "No bundle is loaded");
    return false;
}

static int64_t copy_out(Bridge *b, const void *data, size_t len, uint8_t *out, size_t out_len) {
    if (len > out_len) {
        char message[96];
        snprintf(message, sizeof message, "Output buffer too small: %zu bytes needed, got %zu", len, out_len);
        set_error(b, message);
        return -(int64_t)len;
    }
    memcpy(out, data, len);
    return (int64_t)len;
}

// ---- Public API ------------------------------------------------------------

uint64_t mc_new(void) {
    Bridge *b = calloc(1, sizeof *b);
    if (!b) return 0;
    b->list = b->describe = b->render = b->reset = JS_UNDEFINED;
    b->rt = JS_NewRuntime();
    if (b->rt) {
        enter_thread(b);
        // Scenes allocate a lot of short-lived objects next to a stable node tree.
        JS_SetGCThreshold(b->rt, 64 * 1024 * 1024);
        b->ctx = JS_NewContext(b->rt);
    }
    if (b->ctx) {
        JS_SetContextOpaque(b->ctx, b);
        if (install_globals(b)) return (uint64_t)(uintptr_t)b;
    }
    mc_free((uint64_t)(uintptr_t)b);
    return 0;
}

void mc_free(uint64_t handle) {
    Bridge *b = bridge_of(handle);
    if (!b) return;
    if (b->ctx) {
        enter_thread(b);
        free_host(b);
        JS_FreeContext(b->ctx);
    }
    if (b->rt) JS_FreeRuntime(b->rt);
    for (int i = 0; i <= MAX_FACES; i++) {
        release_face(&b->faces[i]);
    }
    clear_advances(b);
    free(b->advances);
    free(b->out.data);
    free(b->error.data);
    free(b);
}

int32_t mc_register_font(uint64_t handle, uint8_t family_id, uint16_t weight, uint8_t italic, const uint8_t *ttf_ptr,
                         size_t ttf_len) {
    Bridge *b = bridge_of(handle);
    if (!b) return -1;
    b->error.len = 0;
    if (family_id >= FAMILY_COUNT) {
        set_error(b, "Unknown font family");
        return -1;
    }
    if (!ttf_ptr || ttf_len == 0 || ttf_len > INT32_MAX) {
        set_error(b, "Not a TrueType or OpenType font");
        return -1;
    }
    italic = italic != 0;
    CTFontRef font = NULL;
    CFDataRef data = CFDataCreate(NULL, ttf_ptr, (CFIndex)ttf_len);
    CTFontDescriptorRef descriptor = data ? CTFontManagerCreateFontDescriptorFromData(data) : NULL;
    if (descriptor) {
        font = CTFontCreateWithFontDescriptor(descriptor, MEASURE_SIZE, NULL);
        CFRelease(descriptor);
    }
    if (data) CFRelease(data);
    if (!font) {
        set_error(b, "Not a TrueType or OpenType font");
        return -1;
    }
    // Variable fonts are set to the weight they are registered for.
    double low, high;
    Face face = {.family = family_id, .italic = italic, .weight = weight, .font = font};
    if (axis_range(font, AXIS_OPTICAL, &low, &high)) {
        face.optical_min = low < 1 ? 1 : low > MAX_OPTICAL - 1 ? MAX_OPTICAL - 1 : (int)ceil(low);
        face.optical_max = high < face.optical_min ? face.optical_min : high > MAX_OPTICAL - 1 ? MAX_OPTICAL - 1 : (int)high;
        face.optical = calloc(MAX_OPTICAL, sizeof *face.optical);
    } else if (axis_range(font, AXIS_WEIGHT, &low, &high)) {
        CTFontRef instance = create_instance(font, weight < low ? low : weight > high ? high : weight, -1);
        if (instance) {
            CFRelease(font);
            face.font = instance;
        }
    }
    int at = 0;
    while (at < b->face_count && !(b->faces[at].family == family_id && b->faces[at].weight == weight &&
                                   b->faces[at].italic == italic)) {
        at++;
    }
    if (at == MAX_FACES) {
        release_face(&face);
        set_error(b, "Too many fonts are registered");
        return -1;
    }
    if (at == b->face_count) {
        b->face_count++;
    } else {
        release_face(&b->faces[at]);
    }
    b->faces[at] = face;
    clear_advances(b);
    if (!JS_IsUndefined(b->reset)) {
        enter_thread(b);
        JSValue result = JS_Call(b->ctx, b->reset, JS_UNDEFINED, 0, NULL);
        if (JS_IsException(result)) {
            set_js_error(b);
            return -1;
        }
        JS_FreeValue(b->ctx, result);
    }
    return 0;
}

int32_t mc_load_bundle(uint64_t handle, const uint8_t *code_ptr, size_t code_len) {
    Bridge *b = bridge_of(handle);
    if (!b) return -1;
    JSContext *ctx = b->ctx;
    enter_thread(b);
    b->error.len = 0;
    free_host(b);

    // JS_Eval needs a NUL after the source.
    char *code = code_len < SIZE_MAX ? malloc(code_len + 1) : NULL;
    if (!code) {
        set_error(b, "Out of memory");
        return -1;
    }
    if (code_len) memcpy(code, code_ptr, code_len);
    code[code_len] = 0;

    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "__mcHost", JS_UNDEFINED);
    JSValue result = JS_Eval(ctx, code, code_len, "bundle.js", JS_EVAL_TYPE_GLOBAL);
    free(code);
    bool ok = !JS_IsException(result);
    if (!ok) set_js_error(b);
    JS_FreeValue(ctx, result);
    ok = ok && drain_jobs(b);
    if (ok) {
        JSValue host = JS_GetPropertyStr(ctx, global, "__mcHost");
        if (JS_IsObject(host)) {
            b->list = JS_GetPropertyStr(ctx, host, "list");
            b->describe = JS_GetPropertyStr(ctx, host, "describe");
            b->render = JS_GetPropertyStr(ctx, host, "render");
            b->reset = JS_GetPropertyStr(ctx, host, "reset");
        }
        JS_FreeValue(ctx, host);
        if (!JS_IsFunction(ctx, b->list) || !JS_IsFunction(ctx, b->describe) || !JS_IsFunction(ctx, b->render) ||
            !JS_IsFunction(ctx, b->reset)) {
            free_host(b);
            set_error(b, "Not a Motion Canvas bundle: build it with js/mc/bundle.mjs from a project file");
            ok = false;
        }
    }
    JS_FreeValue(ctx, global);
    return ok ? 0 : -1;
}

static int64_t compositions(uint64_t handle, bool play, uint8_t *out_ptr, size_t out_len) {
    Bridge *b = bridge_of(handle);
    if (!b) return -1;
    enter_thread(b);
    b->error.len = 0;
    if (!has_bundle(b)) return -1;
    JSValue json = JS_Call(b->ctx, play ? b->list : b->describe, JS_UNDEFINED, 0, NULL);
    size_t len;
    const char *text = JS_IsException(json) ? NULL : JS_ToCStringLen(b->ctx, &len, json);
    int64_t written = -1;
    if (text) {
        written = copy_out(b, text, len, out_ptr, out_len);
        JS_FreeCString(b->ctx, text);
    } else {
        set_js_error(b);
    }
    JS_FreeValue(b->ctx, json);
    return written;
}

int64_t mc_list_compositions(uint64_t handle, uint8_t *out_ptr, size_t out_len) {
    return compositions(handle, true, out_ptr, out_len);
}

int64_t mc_describe(uint64_t handle, uint8_t *out_ptr, size_t out_len) {
    return compositions(handle, false, out_ptr, out_len);
}

int64_t mc_render_frame(uint64_t handle, const uint8_t *comp_id_ptr, size_t comp_id_len, int32_t frame,
                        uint8_t *out_ptr, size_t out_len) {
    Bridge *b = bridge_of(handle);
    if (!b) return -1;
    enter_thread(b);
    b->error.len = 0;
    if (!has_bundle(b)) return -1;
    // Leaves b->out alone when nothing has changed since the previous frame.
    JSValue args[2] = {JS_NewStringLen(b->ctx, comp_id_len ? (const char *)comp_id_ptr : "", comp_id_len),
                       JS_NewInt32(b->ctx, frame)};
    JSValue result = JS_IsException(args[0]) ? JS_EXCEPTION
                                             : JS_Call(b->ctx, b->render, JS_UNDEFINED, 2, (JSValueConst *)args);
    JS_FreeValue(b->ctx, args[0]);
    if (JS_IsException(result)) {
        set_js_error(b);
        return -1;
    }
    JS_FreeValue(b->ctx, result);
    if (b->oom) {
        set_error(b, "Out of memory");
        return -1;
    }
    put_u32(b->out.data + 16, b->cmd_count);
    return copy_out(b, b->out.data, b->out.len, out_ptr, out_len);
}

int64_t mc_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len) {
    Bridge *b = bridge_of(handle);
    if (!b) return 0;
    size_t len = b->error.len;
    if (len > out_len) {
        len = out_len;
        // Do not cut a UTF-8 sequence in half.
        while (len > 0 && (b->error.data[len] & 0xC0) == 0x80) len--;
    }
    if (len) memcpy(out_ptr, b->error.data, len);
    return (int64_t)len;
}
