// What hgb asks macOS about itself.
#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Write the absolute path of the running executable, with symlinks resolved, not
// NUL-terminated. Returns the number of bytes written, -1 on error, or -needed_bytes
// when out_len is too small, in which case nothing is written.
int64_t hgb_exe_path(uint8_t *out_ptr, size_t out_len);

#ifdef __cplusplus
}
#endif
