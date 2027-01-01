/*
** Force-included ahead of every source (see scripts/build-wasm.ts) to fit Lua's
** OS-facing parts to WASI, which has no signals, processes or temporary files.
*/
#ifndef WORKERS_LUA_WASI_CONFIG_H
#define WORKERS_LUA_WASI_CONFIG_H

#include <stdio.h>

/* wasm is single-threaded, so the hook flags Lua marks volatile for signal handlers can be plain ints */
#define l_signalT int

/* os.execute() reports that no shell is available, as the C standard allows */
#define l_system(cmd) ((cmd) == NULL ? 0 : -1)

/* os.tmpname() and io.tmpfile() fail, returning an error rather than missing at link time */
#define LUA_TMPNAMBUFSIZE 32
#define lua_tmpnam(b, e) ((void)(b), (e) = 1)
#define tmpfile() NULL

/*
** Lua seeds its string hashes and math.random from the time and a stack address, which is the same in every wasm
** instance: the seed is the host's randomness instead (bridge.c), so table keys can't be chosen to collide
*/
unsigned int wl_makeseed(void);
#define luai_makeseed wl_makeseed

/* wasi-libc's locales all use '.' and compare strings bytewise, so Lua needn't ask them */
#define lua_getlocaledecpoint() '.'
#define l_strcoll strcmp

/* number formatting with a fast path for integers (see format.c) */
__attribute__((format(printf, 3, 4))) int wl_snprintf(char *restrict out, size_t size, const char *restrict format, ...);
#define snprintf wl_snprintf

/* how much a heap grows at least before a collection: half of a small one, as bridge.c asks for, is used up at once */
#define WL_MINDEBT ((l_mem)2 << 20)

#endif
