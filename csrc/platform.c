#include "platform.h"

#include <limits.h>
#include <mach-o/dyld.h>
#include <stdlib.h>
#include <string.h>

int64_t hgb_exe_path(uint8_t *out_ptr, size_t out_len) {
    char raw[PATH_MAX];
    char real[PATH_MAX];
    uint32_t size = sizeof raw;
    // realpath takes no longer paths either.
    if (_NSGetExecutablePath(raw, &size) != 0 || !realpath(raw, real)) return -1;
    size_t len = strlen(real);
    if (len > out_len) return -(int64_t)len;
    memcpy(out_ptr, real, len);
    return (int64_t)len;
}
