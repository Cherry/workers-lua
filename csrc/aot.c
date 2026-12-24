/*
** Calls into numeric kernels the build compiled ahead of time (src/aot/) into a project's kernels.wasm, which adds
** them to this module's function table when the Worker starts.
**
** A kernel runs a Lua function with unboxed numbers when its arguments are numbers. Kernels have no side effects, so
** when one can't finish (an argument isn't a number, a division by zero, recursion too deep), the interpreter simply
** runs the call instead, with Lua's exact semantics and errors. ldo.c calls in here for prototypes with one
** (see the patch in scripts/build-wasm.ts).
*/
#include <math.h>
#include <stddef.h>
#include <stdint.h>

#include "lua.h"
#include "lauxlib.h"

#include "lobject.h"
#include "lopcodes.h"
#include "lstate.h"
#include "lfunc.h"
#include "lvm.h"

#define EXPORT(name) __attribute__((export_name(#name)))

/*
** The stack kernels may use before giving the call back to the interpreter, in units a call is charged by its size
** (src/aot/compile.ts): 64 bytes of V8's stack, and 8 slots of the Lua stack the interpreter would use instead
*/
#define AOT_BUDGET 4096

/* the calls in a row a kernel can turn down before a function with general code goes on without it */
#define MAX_MISSES 16

/* the interpreter's stack limit (LUAI_MAXSTACK in ldo.c), which a call near it must reach as the interpreter would */
#define AOT_MAXSTACK 1000000

/* src/aot/ reads arguments and writes results in this layout */
_Static_assert(sizeof(StackValue) == 16, "StackValue is 16 bytes");
_Static_assert(offsetof(TValue, tt_) == 8, "the tag follows the 8-byte value");
_Static_assert(LUA_VNUMINT == 0x03 && LUA_VNUMFLT == 0x13, "number tags");
_Static_assert(LUA_VNIL == 0x00 && LUA_VFALSE == 0x01 && LUA_VTRUE == 0x11, "nil and boolean tags");

/* returns how many results it wrote at func (0 or 1), -1 to run the interpreter, or -2 when it ran out of stack budget */
typedef int32_t (*Kernel)(StackValue *func, int32_t nargs, int32_t depth);

lua_State *wl_main_state(void);

/* After a kernel runs out of depth, the interpreter runs the calls in a span of the stack above it, so that deep
** recursion doesn't make kernels start over at every level */
static struct {
	lua_State *L;
	ptrdiff_t from;
	ptrdiff_t to;
} interpreted;

static int32_t runs;

/* runs the kernel for the Lua function at func, returning its number of results at func, or -1 to interpret it */
static int run(lua_State *L, StkId func) {
	if (L->hookmask) {
		return -1;
	}
	ptrdiff_t at = savestack(L, func);
	if (interpreted.L == L) {
		if (at < interpreted.from) {
			interpreted.L = NULL;
		} else if (at < interpreted.to) {
			return -1;
		}
	}
	/* deep in the stack, the interpreter might overflow it where a kernel wouldn't */
	if (func - L->stack.p > AOT_MAXSTACK - AOT_BUDGET * 8) {
		return -1;
	}
	/* function pointers are table indices in wasm */
	Proto *p = clLvalue(s2v(func))->p;
	Kernel kernel = (Kernel)(uintptr_t)p->wl_kernel;
	int n = kernel(func, (int32_t)(L->top.p - func) - 1, AOT_BUDGET);
	if (n == -2) {
		/* about half the Lua stack the kernel reached */
		interpreted.L = L;
		interpreted.from = at;
		interpreted.to = at + (ptrdiff_t)AOT_BUDGET * 4 * (ptrdiff_t)sizeof(StackValue);
		return -1;
	}
	if (n >= 0) {
		runs++;
		p->wl_misses = 0;
	} else if (p->wl_code != 0 && ++p->wl_misses == MAX_MISSES) {
		/* it's called with something other than numbers, so trying its kernel first only costs time */
		p->wl_kernel = 0;
		p->wl_direct = p->wl_code;
	}
	return n;
}

/* For luaD_precall: runs a kernel and leaves 'wanted' results at func as poscall would, or returns 0 */
int wl_aot_precall(lua_State *L, StkId func, int wanted) {
	int n = run(L, func);
	if (n < 0) {
		return 0;
	}
	if (wanted == LUA_MULTRET) {
		wanted = n;
	}
	for (int i = n; i < wanted; i++) {
		setnilvalue(s2v(func + i));
	}
	L->top.p = func + wanted;
	return 1;
}

/* For luaD_pretailcall: like a C function, returns the number of results it left at func, or -1 */
int wl_aot_pretailcall(lua_State *L, StkId func) {
	int n = run(L, func);
	if (n >= 0) {
		L->top.p = func + n;
	}
	return n;
}

/* Whether p has no loop or call. Entering its kernel from Lua then costs more than its few instructions. */
static int isleaf(const Proto *p) {
	for (int i = 0; i < p->sizecode; i++) {
		OpCode op = GET_OPCODE(p->code[i]);
		if (op == OP_CALL || op == OP_TAILCALL || op == OP_FORLOOP || (op == OP_JMP && GETARG_sJ(p->code[i]) < 0)) {
			return 0;
		}
	}
	return 1;
}

/*
** Attaches the kernel at table index 'kernel' to a prototype of the module 'name' (as preloaded): the prototype at
** 'path', a list of 'depth' indices into nested prototypes. Returns 0 when there's no such prototype.
*/
EXPORT(wl_aot_attach) int32_t wl_aot_attach(const char *name, size_t namelen, const int32_t *path, int32_t depth, int32_t kernel) {
	lua_State *L = wl_main_state();
	lua_getfield(L, LUA_REGISTRYINDEX, LUA_PRELOAD_TABLE);
	lua_pushlstring(L, name, namelen);
	lua_rawget(L, -2);
	if (!lua_isfunction(L, -1) || lua_iscfunction(L, -1)) {
		lua_pop(L, 2);
		return 0;
	}
	Proto *p = clLvalue(s2v(L->top.p - 1))->p;
	lua_pop(L, 2);
	for (int32_t i = 0; i < depth; i++) {
		if (path[i] < 0 || path[i] >= p->sizep) {
			return 0;
		}
		p = p->p[path[i]];
	}
	/* src/aot/baseline.ts's code for the function, when there is any, is attached first */
	if (p->wl_code == 0 || !isleaf(p)) {
		p->wl_kernel = (unsigned)kernel;
		p->wl_direct = 0;
	}
	return 1;
}

/* How many calls kernels have run to the end, for tests and benchmarks */
EXPORT(wl_aot_runs) int32_t wl_aot_runs(void) {
	return runs;
}

/* Float modulo and power as the interpreter computes them, for kernels */
EXPORT(wl_aot_fmod) double wl_aot_fmod(double a, double b) {
	return luaV_modf(NULL, a, b);
}

EXPORT(wl_aot_pow) double wl_aot_pow(double a, double b) {
	return luai_numpow(NULL, a, b);
}
