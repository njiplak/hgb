// See qjs_bridge.h. The JS side (js/style.ts, js/core.ts) resolves CSS into a
// shared array of numeric slots; __sirNative.box() and .text() turn those slots
// into SIR1 node records.
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "qjs_bridge.h"

#include <float.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../vendor/quickjs/quickjs.h"

enum { MAX_STOPS = 8, HEADER_SIZE = 20, NODE_SIZE = 132 };

// Must match `const enum Slot` in js/style.ts.
enum {
    S_Position, S_Display, S_FlexDirection, S_FlexWrap, S_Justify, S_AlignItems, S_BoxSizing,
    S_WidthUnit, S_HeightUnit, S_BasisUnit, S_Width, S_Height, S_MaxWidth,
    S_Left, S_Top, S_Right, S_Bottom, S_Grow, S_Shrink, S_Basis,
    S_PadTop, S_PadRight, S_PadBottom, S_PadLeft,
    S_MarginTop, S_MarginRight, S_MarginBottom, S_MarginLeft,
    S_RowGap, S_ColGap, S_BgColor, S_BorderWidth, S_BorderColor, S_BorderRadius, S_Opacity,
    S_TextColor, S_FontSize, S_FontWeight, S_LineHeight,
    S_HasShadow, S_HasTransform, S_GradCount, S_GradAngle, S_GradStops,
    S_Shadow = S_GradStops + 2 * MAX_STOPS,
    S_Transform = S_Shadow + 5,
    SLOT_COUNT = S_Transform + 6,
};

enum { TRIM_LEFT = 1, TRIM_RIGHT = 2 };

typedef struct {
    uint8_t *data;
    size_t len, cap;
} Buf;

// What the JS side currently has resolved by __sirHost.prepare().
enum { PREPARED_NONE, PREPARED_ALL, PREPARED_ONE };

typedef struct {
    JSRuntime *rt;
    JSContext *ctx;
    JSValue prepare, list, render; // functions of __sirHost
    Buf sir;
    uint32_t node_count;
    double slots[SLOT_COUNT];
    int prepared;
    Buf comp_id, props; // key of the prepared state
    Buf error;
} Bridge;

static Bridge *bridge_of(uint64_t handle) { return (Bridge *)(uintptr_t)handle; }

// ---- Buffers ---------------------------------------------------------------

static bool buf_reserve(Buf *b, size_t extra) {
    if (extra <= b->cap - b->len) return true;
    if (extra > SIZE_MAX / 2 - b->len) return false;
    size_t cap = b->cap ? b->cap : 256;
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

static bool buf_set(Buf *b, const void *data, size_t len) {
    b->len = 0;
    return buf_append(b, data, len);
}

static bool buf_equals(const Buf *b, const uint8_t *data, size_t len) {
    return b->len == len && (len == 0 || memcmp(b->data, data, len) == 0);
}

// ---- Errors ----------------------------------------------------------------

static void set_error(Bridge *b, const char *message) { buf_set(&b->error, message, strlen(message)); }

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

// ---- SIR1 encoding ---------------------------------------------------------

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

static uint8_t *put_u8_slot(uint8_t *p, double v) {
    *p = (uint8_t)to_uint(v, 255);
    return p + 1;
}

static void reset_slots(Bridge *b) {
    double *s = b->slots;
    memset(b->slots, 0, sizeof b->slots);
    s[S_MaxWidth] = s[S_Left] = s[S_Top] = s[S_Right] = s[S_Bottom] = __builtin_nan("");
    s[S_Shrink] = 1;
    s[S_Opacity] = 1;
    s[S_TextColor] = 0x000000ff;
    s[S_FontSize] = 16;
    s[S_FontWeight] = 400;
    s[S_LineHeight] = -1; // normal
}

// Writes the node described by the slots, then resets them. Returns its index,
// or -1 when out of memory.
static int32_t write_node(Bridge *b, int kind, int32_t parent) {
    const double *s = b->slots;
    const uint32_t stops = to_uint(s[S_GradCount], MAX_STOPS);
    const bool shadow = s[S_HasShadow] != 0, transform = s[S_HasTransform] != 0;
    if (b->node_count >= INT32_MAX ||
        !buf_reserve(&b->sir, NODE_SIZE + 4 + 8 * MAX_STOPS + 20 + 24)) {
        return -1;
    }
    uint8_t *p = b->sir.data + b->sir.len;
    *p++ = (uint8_t)kind;
    for (int i = S_Position; i <= S_BoxSizing; i++) p = put_u8_slot(p, s[i]);
    p = put_u32(p, (uint32_t)parent);
    for (int i = S_WidthUnit; i <= S_BasisUnit; i++) p = put_u8_slot(p, s[i]);
    *p++ = (uint8_t)((shadow ? 1 : 0) | (transform ? 2 : 0) | (stops << 4));
    for (int i = S_Width; i <= S_ColGap; i++) p = put_f32(p, s[i]);
    p = put_u32(p, to_uint(s[S_BgColor], UINT32_MAX));
    p = put_f32(p, s[S_BorderWidth]);
    p = put_u32(p, to_uint(s[S_BorderColor], UINT32_MAX));
    p = put_f32(p, s[S_BorderRadius]);
    p = put_f32(p, s[S_Opacity]);
    p = put_u32(p, to_uint(s[S_TextColor], UINT32_MAX));
    p = put_f32(p, s[S_FontSize]);
    p = put_u16(p, (uint16_t)to_uint(s[S_FontWeight], UINT16_MAX));
    p = put_u16(p, 0);
    p = put_f32(p, s[S_LineHeight]);
    if (stops) {
        p = put_f32(p, s[S_GradAngle]);
        for (uint32_t i = 0; i < stops; i++) {
            p = put_f32(p, s[S_GradStops + 2 * i]);
            p = put_u32(p, to_uint(s[S_GradStops + 2 * i + 1], UINT32_MAX));
        }
    }
    if (shadow) {
        for (int i = 0; i < 4; i++) p = put_f32(p, s[S_Shadow + i]);
        p = put_u32(p, to_uint(s[S_Shadow + 4], UINT32_MAX));
    }
    if (transform) {
        for (int i = 0; i < 6; i++) p = put_f32(p, s[S_Transform + i]);
    }
    b->sir.len = (size_t)(p - b->sir.data);
    reset_slots(b);
    return (int32_t)b->node_count++;
}

// Copies UTF-8 text, collapsing CSS whitespace runs (not U+00A0) to one space.
// QuickJS encodes lone surrogates as ED A0..BF xx, which is not valid UTF-8;
// they become U+FFFD. `out` needs room for `len` bytes.
static size_t clean_text(uint8_t *out, const uint8_t *in, size_t len, int trim) {
    size_t n = 0;
    bool space = false;
    for (size_t i = 0; i < len; i++) {
        uint8_t c = in[i];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f') {
            space = true;
            continue;
        }
        if (space && (n > 0 || !(trim & TRIM_LEFT))) out[n++] = ' ';
        space = false;
        if (c == 0xED && i + 2 < len && in[i + 1] >= 0xA0) {
            out[n++] = 0xEF;
            out[n++] = 0xBF;
            out[n++] = 0xBD;
            i += 2;
        } else {
            out[n++] = c;
        }
    }
    // Text made only of whitespace has both edges in the same space.
    if (space && !(trim & TRIM_RIGHT) && (n > 0 || !(trim & TRIM_LEFT))) out[n++] = ' ';
    return n;
}

// ---- __sirNative -----------------------------------------------------------

static JSValue native_reset(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self, (void)argc, (void)argv;
    reset_slots(JS_GetContextOpaque(ctx));
    return JS_UNDEFINED;
}

static JSValue native_begin(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    uint32_t width, height;
    if (JS_ToUint32(ctx, &width, argv[0]) || JS_ToUint32(ctx, &height, argv[1])) return JS_EXCEPTION;
    b->sir.len = 0;
    b->node_count = 0;
    reset_slots(b);
    if (!buf_reserve(&b->sir, HEADER_SIZE)) return JS_ThrowOutOfMemory(ctx);
    uint8_t *p = b->sir.data;
    memcpy(p, "SIR1", 4);
    p = put_u16(p + 4, 1);
    p = put_u16(p, 0);
    p = put_u32(p, width);
    p = put_u32(p, height);
    put_u32(p, 0); // node_count, filled in by qjs_render_frame()
    b->sir.len = HEADER_SIZE;
    return JS_UNDEFINED;
}

static JSValue native_box(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self, (void)argc;
    int32_t parent;
    if (JS_ToInt32(ctx, &parent, argv[0])) return JS_EXCEPTION;
    int32_t index = write_node(JS_GetContextOpaque(ctx), 0, parent);
    return index < 0 ? JS_ThrowOutOfMemory(ctx) : JS_NewInt32(ctx, index);
}

// text(parent, text, trim, color, fontSize, fontWeight, lineHeight): returns the
// node index, or -1 if nothing is left after whitespace processing. The slots
// may already hold the style of the next element, so they are preserved.
static JSValue native_text(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self, (void)argc;
    Bridge *b = JS_GetContextOpaque(ctx);
    int32_t parent, trim, index = -1;
    double type[4];
    if (JS_ToInt32(ctx, &parent, argv[0]) || JS_ToInt32(ctx, &trim, argv[2])) return JS_EXCEPTION;
    for (int i = 0; i < 4; i++) {
        if (JS_ToFloat64(ctx, &type[i], argv[3 + i])) return JS_EXCEPTION;
    }
    size_t len;
    const char *text = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!text) return JS_EXCEPTION;

    JSValue result = JS_UNDEFINED;
    uint8_t *clean = malloc(len + 1);
    size_t clean_len = clean ? clean_text(clean, (const uint8_t *)text, len, trim) : 0;
    if (!clean || clean_len > UINT32_MAX) {
        result = JS_ThrowOutOfMemory(ctx);
    } else if (clean_len > 0) {
        double saved[SLOT_COUNT];
        memcpy(saved, b->slots, sizeof saved);
        reset_slots(b);
        for (int i = 0; i < 4; i++) b->slots[S_TextColor + i] = type[i];
        index = write_node(b, 1, parent);
        memcpy(b->slots, saved, sizeof saved);
        uint8_t size[4];
        put_u32(size, (uint32_t)clean_len);
        if (index < 0 || !buf_append(&b->sir, size, 4) || !buf_append(&b->sir, clean, clean_len)) {
            result = JS_ThrowOutOfMemory(ctx);
        }
    }
    free(clean);
    JS_FreeCString(ctx, text);
    return JS_IsException(result) ? result : JS_NewInt32(ctx, index);
}

// console.*: one line on stderr, keeping stdout for the host program.
static JSValue console_log(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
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
    fwrite(line.data, 1, line.len, stderr);
    free(line.data);
    return JS_UNDEFINED;
}

static bool add_function(JSContext *ctx, JSValueConst object, const char *name, JSCFunction *fn, int argc) {
    return JS_SetPropertyStr(ctx, object, name, JS_NewCFunction(ctx, fn, name, argc)) >= 0;
}

static bool install_globals(Bridge *b) {
    JSContext *ctx = b->ctx;
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue native = JS_NewObject(ctx);
    JSValue console = JS_NewObject(ctx);
    // The slots stay owned by the Bridge, which outlives the runtime.
    JSValue buffer = JS_NewArrayBuffer(ctx, (uint8_t *)b->slots, sizeof b->slots, 0, NULL, NULL, false);
    JSValue slots = JS_IsException(buffer)
                        ? JS_EXCEPTION
                        : JS_NewTypedArray(ctx, 1, (JSValueConst *)&buffer, JS_TYPED_ARRAY_FLOAT64);
    JS_FreeValue(ctx, buffer);
    bool ok = !JS_IsException(native) && !JS_IsException(console) && !JS_IsException(slots);
    if (ok) {
        // JS_SetPropertyStr takes ownership of the value even when it fails.
        ok = JS_SetPropertyStr(ctx, native, "slots", slots) >= 0 &&
             add_function(ctx, native, "reset", native_reset, 0) &&
             add_function(ctx, native, "begin", native_begin, 2) &&
             add_function(ctx, native, "box", native_box, 1) &&
             add_function(ctx, native, "text", native_text, 7) &&
             add_function(ctx, console, "log", console_log, 0) &&
             add_function(ctx, console, "info", console_log, 0) &&
             add_function(ctx, console, "debug", console_log, 0) &&
             add_function(ctx, console, "warn", console_log, 0) &&
             add_function(ctx, console, "error", console_log, 0) &&
             JS_SetPropertyStr(ctx, global, "__sirNative", JS_DupValue(ctx, native)) >= 0 &&
             JS_SetPropertyStr(ctx, global, "console", JS_DupValue(ctx, console)) >= 0;
    } else {
        JS_FreeValue(ctx, slots);
    }
    JS_FreeValue(ctx, console);
    JS_FreeValue(ctx, native);
    JS_FreeValue(ctx, global);
    return ok;
}

// ---- Calling into JS -------------------------------------------------------

// Sizes QuickJS's stack limit for the calling thread: handles may move between
// threads, and secondary threads on macOS only have 512 KiB.
static void enter_thread(Bridge *b) {
    enum { MARGIN = 96 * 1024, FALLBACK = 256 * 1024, LIMIT = 4 * 1024 * 1024 };
    uintptr_t low = 0, high = 0;
    pthread_t self = pthread_self();
#if defined(__APPLE__)
    high = (uintptr_t)pthread_get_stackaddr_np(self);
    low = high - pthread_get_stacksize_np(self);
#elif defined(__linux__)
    pthread_attr_t attr;
    if (pthread_getattr_np(self, &attr) == 0) {
        void *base;
        size_t size;
        if (pthread_attr_getstack(&attr, &base, &size) == 0) {
            low = (uintptr_t)base;
            high = low + size;
        }
        pthread_attr_destroy(&attr);
    }
#else
    (void)self;
#endif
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
    JS_FreeValue(b->ctx, b->prepare);
    JS_FreeValue(b->ctx, b->list);
    JS_FreeValue(b->ctx, b->render);
    b->prepare = b->list = b->render = JS_UNDEFINED;
    b->prepared = PREPARED_NONE;
}

// Resolves composition metadata unless this exact request is already resolved.
static bool prepare(Bridge *b, int kind, const uint8_t *id, size_t id_len, const uint8_t *props, size_t props_len) {
    JSContext *ctx = b->ctx;
    if (JS_IsUndefined(b->prepare)) {
        set_error(b, "No bundle is loaded");
        return false;
    }
    if (b->prepared == kind && buf_equals(&b->comp_id, id, id_len) && buf_equals(&b->props, props, props_len)) {
        return true;
    }
    b->prepared = PREPARED_NONE;
    JSValue args[2] = {
        kind == PREPARED_ONE ? JS_NewStringLen(ctx, id_len ? (const char *)id : "", id_len) : JS_NULL,
        JS_NewStringLen(ctx, props_len ? (const char *)props : "", props_len),
    };
    JSValue result = JS_IsException(args[0]) || JS_IsException(args[1])
                         ? JS_EXCEPTION
                         : JS_Call(ctx, b->prepare, JS_UNDEFINED, 2, (JSValueConst *)args);
    JS_FreeValue(ctx, args[0]);
    JS_FreeValue(ctx, args[1]);
    if (JS_IsException(result)) {
        set_js_error(b);
        return false;
    }
    JS_FreeValue(ctx, result);
    if (!drain_jobs(b)) return false;
    if (!buf_set(&b->comp_id, id, id_len) || !buf_set(&b->props, props, props_len)) {
        set_error(b, "Out of memory");
        return false;
    }
    b->prepared = kind;
    return true;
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

uint64_t qjs_new(void) {
    Bridge *b = calloc(1, sizeof *b);
    if (!b) return 0;
    b->prepare = b->list = b->render = JS_UNDEFINED;
    b->rt = JS_NewRuntime();
    if (b->rt) {
        enter_thread(b);
        b->ctx = JS_NewContext(b->rt);
    }
    if (b->ctx) {
        JS_SetContextOpaque(b->ctx, b);
        reset_slots(b);
        if (install_globals(b)) return (uint64_t)(uintptr_t)b;
    }
    qjs_free((uint64_t)(uintptr_t)b);
    return 0;
}

void qjs_free(uint64_t handle) {
    Bridge *b = bridge_of(handle);
    if (!b) return;
    if (b->ctx) {
        enter_thread(b);
        free_host(b);
        JS_FreeContext(b->ctx);
    }
    if (b->rt) JS_FreeRuntime(b->rt);
    free(b->sir.data);
    free(b->comp_id.data);
    free(b->props.data);
    free(b->error.data);
    free(b);
}

int32_t qjs_load_bundle(uint64_t handle, const uint8_t *code_ptr, size_t code_len) {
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
    JS_SetPropertyStr(ctx, global, "__sirHost", JS_UNDEFINED);
    JSValue result = JS_Eval(ctx, code, code_len, "bundle.js", JS_EVAL_TYPE_GLOBAL);
    free(code);
    bool ok = !JS_IsException(result);
    if (!ok) set_js_error(b);
    JS_FreeValue(ctx, result);
    ok = ok && drain_jobs(b);
    if (ok) {
        JSValue host = JS_GetPropertyStr(ctx, global, "__sirHost");
        if (JS_IsObject(host)) {
            b->prepare = JS_GetPropertyStr(ctx, host, "prepare");
            b->list = JS_GetPropertyStr(ctx, host, "list");
            b->render = JS_GetPropertyStr(ctx, host, "render");
        }
        JS_FreeValue(ctx, host);
        if (!JS_IsFunction(ctx, b->prepare) || !JS_IsFunction(ctx, b->list) || !JS_IsFunction(ctx, b->render)) {
            free_host(b);
            set_error(b, "Not a composition bundle: build it with js/bundle.mjs from an entry that imports remotion");
            ok = false;
        }
    }
    JS_FreeValue(ctx, global);
    return ok ? 0 : -1;
}

int64_t qjs_list_compositions(uint64_t handle, const uint8_t *props_json_ptr, size_t props_json_len,
                              uint8_t *out_ptr, size_t out_len) {
    Bridge *b = bridge_of(handle);
    if (!b) return -1;
    enter_thread(b);
    b->error.len = 0;
    if (!prepare(b, PREPARED_ALL, NULL, 0, props_json_ptr, props_json_len)) return -1;
    JSValue json = JS_Call(b->ctx, b->list, JS_UNDEFINED, 0, NULL);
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

int64_t qjs_render_frame(uint64_t handle, const uint8_t *comp_id_ptr, size_t comp_id_len,
                         const uint8_t *props_json_ptr, size_t props_json_len, int32_t frame,
                         uint8_t *out_ptr, size_t out_len) {
    Bridge *b = bridge_of(handle);
    if (!b) return -1;
    enter_thread(b);
    b->error.len = 0;
    if (!prepare(b, PREPARED_ONE, comp_id_ptr, comp_id_len, props_json_ptr, props_json_len)) return -1;
    JSValue arg = JS_NewInt32(b->ctx, frame);
    JSValue result = JS_Call(b->ctx, b->render, JS_UNDEFINED, 1, (JSValueConst *)&arg);
    if (JS_IsException(result)) {
        set_js_error(b);
        return -1;
    }
    JS_FreeValue(b->ctx, result);
    put_u32(b->sir.data + 16, b->node_count);
    return copy_out(b, b->sir.data, b->sir.len, out_ptr, out_len);
}

int64_t qjs_last_error(uint64_t handle, uint8_t *out_ptr, size_t out_len) {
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
