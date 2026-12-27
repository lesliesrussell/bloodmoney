#include <stddef.h>
#include <stdint.h>

#ifndef __wasm__
#include <dlfcn.h>
#include <stdlib.h>

static void *open_runtime(void) {
    const char *path = getenv("BLOODMONEY_GUEST_RUNTIME");
    return path && *path ? dlopen(path, RTLD_NOW | RTLD_LOCAL) : NULL;
}
#endif

int32_t bloodmoney_invoke_guest(uint32_t mode, const uint8_t *module, size_t length,
                              uint64_t caller, uint64_t time, uint64_t depositor,
                              uint64_t deadline, uint32_t action) {
#ifdef __wasm__
    return -1;
#else
    void *library = open_runtime();
    if (!library) return -1;

    typedef int32_t (*invoke_fn)(uint32_t, const uint8_t *, size_t, uint64_t,
                                uint64_t, uint64_t, uint64_t, uint32_t);
    invoke_fn invoke = (invoke_fn)dlsym(library, "bloodmoney_guest_v1");
    int32_t result = invoke ? invoke(mode, module, length, caller, time, depositor, deadline, action) : -1;
    dlclose(library);
    return result;
#endif
}

int32_t bloodmoney_invoke_program(uint32_t mode, const uint8_t *module, size_t length,
                                const uint64_t *input, size_t input_length,
                                uint64_t *output, size_t output_length,
                                uint64_t caller, uint64_t deployer, uint64_t time, uint64_t attached,
                                uint64_t available, uint32_t selector) {
#ifdef __wasm__
    return -1;
#else
    void *library = open_runtime();
    if (!library) return -1;

    typedef int32_t (*invoke_fn)(uint32_t, const uint8_t *, size_t, const uint64_t *, size_t,
                                uint64_t *, size_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint32_t);
    invoke_fn invoke = (invoke_fn)dlsym(library, "bloodmoney_program_v1");
    int32_t result = invoke ? invoke(mode, module, length, input, input_length, output,
                                    output_length, caller, deployer, time, attached, available, selector) : -1;
    dlclose(library);
    return result;
#endif
}
