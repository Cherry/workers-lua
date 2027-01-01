/*
** Runs Lua functions compiled ahead of time to straight wasm (src/aot/baseline.ts), linked into the project's lua.wasm.
**
** Compiled code does what the interpreter would, on the same Lua stack. Where it can't (an arithmetic metamethod, an
** error, an instruction it doesn't compile), it returns the instruction's index, and the interpreter runs the function
** from there, calling back in where each loop starts over (the patch to lvm.c in scripts/build-wasm.ts). The helpers
** here are the parts compiled code calls rather than inlines.
*/
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "lua.h"
#include "lauxlib.h"

#include "ldebug.h"
#include "ldo.h"
#include "lfunc.h"
#include "lgc.h"
#include "lobject.h"
#include "lopcodes.h"
#include "lstate.h"
#include "lstring.h"
#include "ltable.h"
#include "ltm.h"
#include "lvm.h"

#define EXPORT(name) __attribute__((export_name(#name)))

/* what compiled code returns when a C function it called yielded by returning (see the ldo.c patch) */
#define BASE_YIELDED (-1)
/* compiled code's result when it called a Lua function, which the interpreter runs from its start */
#define BASE_CALLED (-2)
/* compiled code's result when the function returned */
#define BASE_RETURNED (-3)

/* the layout src/aot/baseline.ts compiles against */
_Static_assert(sizeof(StackValue) == 16 && offsetof(TValue, tt_) == 8, "TValue");
_Static_assert(offsetof(CallInfo, func) == 0 && offsetof(CallInfo, top) == 4 && offsetof(CallInfo, previous) == 8 && offsetof(CallInfo, next) == 12 && offsetof(CallInfo, u.l.savedpc) == 16 && offsetof(CallInfo, u.l.trap) == 20 && offsetof(CallInfo, callstatus) == 32, "CallInfo");
_Static_assert(offsetof(LClosure, p) == 12 && offsetof(LClosure, upvals) == 16, "LClosure");
_Static_assert(offsetof(Proto, numparams) == 6 && offsetof(Proto, maxstacksize) == 8 && offsetof(Proto, k) == 48 && offsetof(Proto, code) == 52 && offsetof(Proto, wl_code) == 84 && offsetof(Proto, wl_direct) == 92, "Proto");
_Static_assert(offsetof(UpVal, v) == 8, "UpVal");
_Static_assert(offsetof(GCObject, marked) == 5, "GCObject");
_Static_assert(offsetof(TString, shrlen) == 7 && offsetof(TString, hash) == 8 && offsetof(TString, u.lnglen) == 12, "TString");
_Static_assert(offsetof(Table, flags) == 6 && maskflags == 0x3F && offsetof(Table, lsizenode) == 7 && offsetof(Table, asize) == 8 && offsetof(Table, array) == 12 && offsetof(Table, node) == 16 && offsetof(Table, metatable) == 20, "Table");
_Static_assert(sizeof(Node) == 24 && offsetof(Node, u.key_tt) == 9 && offsetof(Node, u.next) == 12 && offsetof(Node, u.key_val) == 16, "Node");
_Static_assert(sizeof(unsigned) == 4, "lenhint size");
_Static_assert(BLACKBIT == 5 && WHITEBITS == 0x18, "GC colors");
_Static_assert(LUA_VSHRSTR == 0x04 && LUA_VLNGSTR == 0x14 && LUA_VTABLE == 0x05 && LUA_VLCL == 0x06 && BIT_ISCOLLECTABLE == 0x40, "tags");
_Static_assert(offsetof(TString, shrlen) == 7 && offsetof(TString, u) == 12 && offsetof(TString, contents) == 16, "TString");
_Static_assert(offsetof(global_State, tmname) == 168 && offsetof(global_State, mt) == 268 && TM_INDEX == 0 && TM_GC == 2, "global_State");
_Static_assert(offsetof(lua_State, top) == 8 && offsetof(lua_State, l_G) == 12 && offsetof(lua_State, ci) == 16 && offsetof(lua_State, stack_last) == 20 && offsetof(lua_State, tbclist) == 32 && offsetof(lua_State, hookmask) == 116 && offsetof(lua_State, wl_depth) == 120, "lua_State");

typedef int32_t (*Compiled)(lua_State *L, CallInfo *ci, int32_t pc);

/* lvm.c's own steps, which its patch exports */
int wl_forprep(lua_State *L, StkId ra);
int wl_floatforloop(lua_State *L, StkId ra);
void wl_pushclosure(lua_State *L, Proto *p, UpVal **encup, StkId base, StkId ra);
int wl_next(lua_State *L);
int wl_ipairsaux(lua_State *L);
int wl_join(lua_State *L, int total);
Table *wl_newtable(lua_State *L, StkId ra, const Instruction *pc, unsigned array, unsigned hash);

lua_State *wl_main_state(void);

static int32_t runs;

/* past this, compiled code leaves calls to the interpreter, which doesn't use the wasm stack for them (MAX_DEPTH in
   src/aot/baseline.ts) */
#define MAXDEPTH 160

/* function pointers are table indices in wasm */
static Compiled compiled(const Proto *p) {
	return (Compiled)(uintptr_t)p->wl_code;
}

/*
** For luaV_execute, with ci->u.l.savedpc at the next instruction to run: runs compiled code from there, leaving savedpc
** where the interpreter goes on. Returns 1 when a C function yielded, so luaV_execute returns as OP_CALL would, 2 when
** it called a Lua function, now L->ci, for luaV_execute to start, and 3 when the function returned.
*/
int wl_base_run(lua_State *L, CallInfo *ci) {
	const Proto *p = ci_func(ci)->p;
	runs++;
	int32_t pc = compiled(p)(L, ci, (int32_t)(ci->u.l.savedpc - p->code));
	if (l_likely(pc >= 0)) {
		ci->u.l.savedpc = p->code + pc;
		return 0;
	}
	return -pc;
}

/*
** For ldo.c's unroll, with ci going on after a yield: a loop that yields in each iteration is often back at its start by
** then, where compiled code can go on without starting the interpreter. Returns 0 when luaV_execute has to run L->ci.
*/
int wl_resume(lua_State *L, CallInfo *ci) {
	const Instruction *pc = ci->u.l.savedpc;
	if (ci_func(ci)->p->wl_code == 0 || L->hookmask || ci->u.l.trap) {
		return 0;
	}
	if (GET_OPCODE(*pc) == OP_JMP && GETARG_sJ(*pc) < 0) {
		pc += GETARG_sJ(*pc) + 1;
	} else if (GET_OPCODE(*pc) == OP_FORLOOP) {
		StkId ra = ci->func.p + 1 + GETARG_A(*pc);
		if (!ttisinteger(s2v(ra + 1)) || ivalue(s2v(ra)) == 0) {
			return 0;
		}
		chgivalue(s2v(ra), intop(-, ivalue(s2v(ra)), 1));
		chgivalue(s2v(ra + 2), intop(+, ivalue(s2v(ra + 2)), ivalue(s2v(ra + 1))));
		pc += 1 - GETARG_Bx(*pc);
	} else {
		return 0;
	}
	ci->u.l.savedpc = pc;
	int next = wl_base_run(L, ci);
	return next == -BASE_YIELDED || next == -BASE_RETURNED;
}

/* whether compiled code can run a function it calls, in a frame of the wasm stack */
static int canrun(const lua_State *L) {
	return L->wl_depth < MAXDEPTH && !L->hookmask;
}

/*
** Takes a call of the function in ci to its end, from what its compiled code returned. The caller has counted it in
** L->wl_depth. Returns 1, or BASE_YIELDED.
*/
EXPORT(wl_b_finish) int32_t wl_b_finish(lua_State *L, CallInfo *ci, int32_t pc) {
	while (pc == BASE_CALLED && L->ci == ci) {
		/* a tail call put another function in the same frame */
		const Proto *p = ci_func(ci)->p;
		if (p->wl_code == 0) {
			pc = 0;
		} else {
			ci->u.l.trap = 0; /* C functions use the same memory */
			pc = compiled(p)(L, ci, 0);
		}
	}
	if (pc >= 0 || pc == BASE_CALLED) {
		/* the interpreter goes on from there, up to this function's return */
		if (pc >= 0) {
			ci->u.l.savedpc = ci_func(ci)->p->code + pc;
		}
		ci->callstatus |= CIST_FRESH;
		luaV_execute(L, L->ci);
		pc = L->status == LUA_YIELD ? BASE_YIELDED : BASE_RETURNED;
	}
	L->wl_depth--;
	return pc == BASE_RETURNED ? 1 : pc;
}

/* Runs the Lua function in ci from its start to its end. Returns 1, or BASE_YIELDED. */
static int32_t runfunction(lua_State *L, CallInfo *ci) {
	const Proto *p = ci_func(ci)->p;
	int32_t pc = 0;
	L->wl_depth++;
	if (p->wl_code != 0) {
		runs++;
		ci->u.l.trap = 0;
		pc = compiled(p)(L, ci, 0);
	}
	return wl_b_finish(L, ci, pc);
}

/*
** The frame of a function compiled in place of a call (src/aot/baseline.ts), which only has one while something may look
** at it. 'next' is the instruction after the call in its caller, whose frame is 'caller'.
*/
EXPORT(wl_b_push) CallInfo *wl_b_push(lua_State *L, CallInfo *caller, StkId func, int32_t next, int32_t nresults) {
	const Proto *p = clLvalue(s2v(func))->p;
	CallInfo *ci = caller->next;
	caller->u.l.savedpc = ci_func(caller)->p->code + next;
	L->ci = caller;
	if (ci == NULL) {
		/* a collection for it has to see the function's registers, and whatever is up to the top */
		ptrdiff_t top = savestack(L, L->top.p);
		if (L->top.p < func + 1 + p->maxstacksize) {
			L->top.p = func + 1 + p->maxstacksize;
		}
		ci = luaE_extendCI(L, 1);
		L->top.p = restorestack(L, top);
	}
	ci->func.p = func;
	ci->top.p = func + 1 + p->maxstacksize;
	ci->callstatus = (l_uint32)(nresults + 1);
	ci->u.l.savedpc = p->code;
	ci->u.l.trap = 0;
	L->ci = ci;
	return ci;
}

/*
** luaD_precall for a compiled function called with nothing in the way (a full stack, a hook, a kernel to try first):
** returns its frame, or NULL to take the general way
*/
static CallInfo *enter(lua_State *L, StkId func, int nresults) {
	const Proto *p = clLvalue(s2v(func))->p;
	CallInfo *ci = L->ci->next;
	if (p->wl_direct == 0 || ci == NULL || !canrun(L) || L->stack_last.p - L->top.p <= p->maxstacksize) {
		return NULL;
	}
	ci->func.p = func;
	ci->top.p = func + 1 + p->maxstacksize;
	ci->callstatus = (l_uint32)(nresults + 1);
	ci->u.l.savedpc = p->code;
	L->ci = ci;
	for (StkId end = func + 1 + p->numparams; L->top.p < end; L->top.p++) {
		setnilvalue(s2v(L->top.p));
	}
	return ci;
}

/* For ldo.c's calls from C: calls a compiled function, or returns 0 */
int wl_call(lua_State *L, StkId func, int nresults) {
	CallInfo *ci = ttisLclosure(s2v(func)) ? enter(L, func, nresults) : NULL;
	if (ci == NULL) {
		return 0;
	}
	/* after an error, lua_resume may have the interpreter go on from this frame, which returns to C */
	ci->callstatus |= CIST_FRESH;
	runfunction(L, ci);
	return 1;
}

/* For ldo.c, which has C functions' calls to Lua functions: luaV_execute(L, ci), entering compiled code directly */
void wl_execute(lua_State *L, CallInfo *ci) {
	if (ci_func(ci)->p->wl_code != 0 && canrun(L)) {
		runfunction(L, ci);
	} else {
		luaV_execute(L, ci);
	}
}

/*
** Library functions compiled code calls without a frame for them, when their arguments are what they mostly are. The
** functions themselves do the rest, and raise the errors.
*/
int wl_type(lua_State *L);
int wl_tostring(lua_State *L);
int wl_setmetatable(lua_State *L);
int wl_byte(lua_State *L);
int wl_sub(lua_State *L);
int wl_floor(lua_State *L);
int wl_ceil(lua_State *L);
int wl_abs(lua_State *L);
int wl_sqrt(lua_State *L);
int wl_max(lua_State *L);
int wl_min(lua_State *L);
int wl_tinsert(lua_State *L);
int wl_tremove(lua_State *L);

enum { NOT_KNOWN,
	TYPE,
	TOSTRING,
	SETMETATABLE,
	BYTE,
	SUB,
	FLOOR,
	MAX,
	MIN,
	TINSERT,
	TREMOVE };

/* which of them a C function is, by its index in the function table */
#define KNOWN_SIZE 2048
static lu_byte known[KNOWN_SIZE];

static void know(lua_CFunction f, lu_byte which) {
	uintptr_t index = (uintptr_t)f;
	/* hidden from the optimizer, which folds known + f to an address with the function's own number, not its table index */
	__asm__("" : "+r"(index));
	if (index < KNOWN_SIZE) {
		known[index] = which;
	}
}

/* what type returns for each type, which the registry keeps */
static TString *typenames[LUA_NUMTYPES];

static void nametypes(lua_State *L) {
	for (int type = 0; type < LUA_NUMTYPES; type++) {
		lua_pushstring(L, ttypename(type));
		typenames[type] = tsvalue(s2v(L->top.p - 1));
		lua_rawsetp(L, LUA_REGISTRYINDEX, (const void *)&typenames[type]);
	}
}

static void knowfunctions(void) {
	know(wl_type, TYPE);
	know(wl_tostring, TOSTRING);
	know(wl_setmetatable, SETMETATABLE);
	know(wl_byte, BYTE);
	know(wl_sub, SUB);
	know(wl_floor, FLOOR);
	know(wl_max, MAX);
	know(wl_min, MIN);
	know(wl_tinsert, TINSERT);
	know(wl_tremove, TREMOVE);
}

/* A string position from the end when negative, as string.sub and string.byte take them; 0 is before the string */
static lua_Integer position(lua_Integer at, size_t len) {
	if (at >= 0) {
		return at;
	}
	return -at > (lua_Integer)len || at == LUA_MININTEGER ? 0 : (lua_Integer)len + at + 1;
}

/*
** Does what the library function f would with the n arguments after ra, leaving its result at ra. Returns 0, having done
** nothing, when f has to be called, or 1 plus its number of results.
*/
static int callknown(lua_State *L, lua_CFunction f, StkId ra, int n) {
	if ((uintptr_t)f >= KNOWN_SIZE || L->hookmask) {
		return 0;
	}
	TValue *result = s2v(ra);
	const TValue *a = s2v(ra + 1);
	const TValue *b = s2v(ra + 2);
	switch (known[(uintptr_t)f]) {
		case TYPE: {
			if (n < 1) {
				return 0;
			}
			setsvalue2s(L, ra, typenames[ttype(a)]);
			return 2;
		}
		case TOSTRING: {
			/* a number's metatable may have __tostring */
			if (n != 1 || !ttisnumber(a) || G(L)->mt[LUA_TNUMBER] != NULL) {
				return 0;
			}
			setobj2s(L, ra, a);
			luaO_tostring(L, result);
			break;
		}
		case SETMETATABLE: {
			if (n != 2 || !ttistable(a) || !ttistable(b) || hvalue(a)->metatable != NULL) {
				return 0;
			}
			Table *t = hvalue(a);
			t->metatable = hvalue(b);
			luaC_objbarrier(L, obj2gco(t), hvalue(b));
			luaC_checkfinalizer(L, obj2gco(t), hvalue(b));
			setobj2s(L, ra, a);
			return 2;
		}
		case BYTE: {
			if (n < 1 || n > 2 || !ttisstring(a) || (n == 2 && !ttisinteger(b))) {
				return 0;
			}
			size_t len = tsslen(tsvalue(a));
			lua_Integer at = position(n == 2 ? ivalue(b) : 1, len);
			if (at < 1 || at > (lua_Integer)len) {
				return 0;
			}
			setivalue(result, (unsigned char)getstr(tsvalue(a))[at - 1]);
			return 2;
		}
		case SUB: {
			if (n < 2 || n > 3 || !ttisstring(a) || !ttisinteger(b) || (n == 3 && !ttisinteger(s2v(ra + 3)))) {
				return 0;
			}
			size_t len = tsslen(tsvalue(a));
			lua_Integer from = position(ivalue(b), len);
			lua_Integer to = position(n == 3 ? ivalue(s2v(ra + 3)) : -1, len);
			if (from < 1) {
				from = 1;
			}
			if (to > (lua_Integer)len) {
				to = (lua_Integer)len;
			}
			if (from == 1 && to == (lua_Integer)len) {
				setobj2s(L, ra, a);
				return 2;
			}
			setsvalue2s(L, ra, from > to ? luaS_newliteral(L, "") : luaS_newlstr(L, getstr(tsvalue(a)) + from - 1, (size_t)(to - from + 1)));
			break;
		}
		case FLOOR: {
			lua_Integer floored;
			if (n != 1) {
				return 0;
			}
			if (ttisinteger(a)) {
				setobj2s(L, ra, a);
			} else if (ttisfloat(a) && lua_numbertointeger(floor(fltvalue(a)), &floored)) {
				setivalue(result, floored);
			} else {
				return 0;
			}
			return 2;
		}
		case MAX:
		case MIN: {
			const TValue *from = a;
			if (n != 2) {
				return 0;
			}
			if (ttisinteger(a) && ttisinteger(b)) {
				from = (known[(uintptr_t)f] == MAX ? ivalue(a) < ivalue(b) : ivalue(b) < ivalue(a)) ? b : a;
			} else if (ttisfloat(a) && ttisfloat(b)) {
				from = (known[(uintptr_t)f] == MAX ? fltvalue(a) < fltvalue(b) : fltvalue(b) < fltvalue(a)) ? b : a;
			} else {
				return 0;
			}
			setobj2s(L, ra, from);
			return 2;
		}
		case TINSERT: {
			if (n != 2 || !ttistable(a) || hvalue(a)->metatable != NULL) {
				return 0;
			}
			Table *t = hvalue(a);
			TValue value;
			setobj(L, &value, b);
			luaH_setint(L, t, l_castU2S(luaH_getn(L, t) + 1), &value);
			luaC_barrierback(L, obj2gco(t), &value);
			return 1;
		}
		case TREMOVE: {
			if (n != 1 || !ttistable(a) || hvalue(a)->metatable != NULL) {
				return 0;
			}
			Table *t = hvalue(a);
			lua_Unsigned last = luaH_getn(L, t);
			if (last == 0 || last > t->asize) {
				return 0;
			}
			lu_byte *tag = getArrTag(t, last - 1);
			farr2val(t, last - 1, *tag, result);
			*tag = LUA_VNIL;
			return 2;
		}
		default: {
			return 0;
		}
	}
	/* the result is a string, which may be new */
	L->top.p = ra + 1;
	luaC_condGC(L, (void)0, (void)0);
	return 2;
}

/* Attaches the compiled function at table index 'fn' to a prototype, as wl_aot_attach does kernels */
EXPORT(wl_base_attach) int32_t wl_base_attach(const char *name, size_t namelen, const int32_t *path, int32_t depth, int32_t fn) {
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
	p->wl_code = (unsigned)fn;
	p->wl_direct = p->wl_kernel == 0 ? p->wl_code : 0;
	if (typenames[0] == NULL) {
		nametypes(L);
		knowfunctions();
	}
	return 1;
}

/* How many times compiled code was entered, for tests and benchmarks */
EXPORT(wl_base_runs) int32_t wl_base_runs(void) {
	return runs;
}

/* What luaV_execute's Protect does before code that can raise errors or collect garbage */
static void savestate(lua_State *L, CallInfo *ci, const Instruction *savedpc) {
	ci->u.l.savedpc = savedpc;
	L->top.p = ci->top.p;
}

/* ra := t[key] when it isn't simply there, as luaV_execute does */
static void finishget(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, const TValue *t, TValue *key, lu_byte tag) {
	savestate(L, ci, savedpc);
	luaV_finishget(L, t, key, ra, tag);
}

/* ra := t[key] (OP_GETTABLE) */
EXPORT(wl_b_gettable) void wl_b_gettable(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, const TValue *t, TValue *key) {
	lu_byte tag;
	if (ttisinteger(key)) {
		luaV_fastgeti(t, ivalue(key), s2v(ra), tag);
	} else {
		luaV_fastget(t, key, s2v(ra), luaH_get, tag);
	}
	if (tagisempty(tag)) {
		finishget(L, ci, savedpc, ra, t, key, tag);
	}
}

/* ra := t[key] for an integer key (OP_GETI) */
EXPORT(wl_b_geti) void wl_b_geti(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, const TValue *t, int64_t key) {
	TValue k;
	setivalue(&k, key);
	wl_b_gettable(L, ci, savedpc, ra, t, &k);
}

/* luaH_getshortstr, inline: the value of a short string key that has one, or NULL */
static inline const TValue *field(const Table *t, const TString *key) {
	const Node *n = gnode(t, lmod(key->hash, sizenode(t)));
	for (;;) {
		if (keyisshrstr(n) && keystrval(n) == key) {
			return isempty(gval(n)) ? NULL : gval(n);
		}
		int next = gnext(n);
		if (next == 0) {
			return NULL;
		}
		n += next;
	}
}

/* What objects with this metatable inherit for a key, or NULL when that takes more than looking in tables */
EXPORT(wl_b_method) const TValue *wl_b_method(lua_State *L, const Table *mt, const TString *key) {
	for (int level = 0; level < 3 && !checknoTM(mt, TM_INDEX); level++) {
		const TValue *class = field(mt, G(L)->tmname[TM_INDEX]);
		if (class == NULL || !ttistable(class)) {
			return NULL;
		}
		const TValue *value = field(hvalue(class), key);
		if (value != NULL) {
			return value;
		}
		mt = hvalue(class)->metatable;
	}
	return NULL;
}

/* ra := t[key] for a short string key (OP_GETFIELD, OP_GETTABUP, OP_SELF) */
EXPORT(wl_b_getfield) void wl_b_getfield(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, const TValue *t, TString *key) {
	if (ttisstring(t)) {
		const TValue *value = wl_b_method(L, G(L)->mt[LUA_TSTRING], key);
		if (value != NULL) {
			setobj2s(L, ra, value);
			return;
		}
	}
	lu_byte tag = LUA_VNOTABLE;
	const TValue *of = t;
	/* a method, or another field an object's class has, is in the first or second table */
	for (int level = 0; level < 4 && ttistable(of); level++) {
		const Table *h = hvalue(of);
		const TValue *value = field(h, key);
		if (value != NULL) {
			setobj2s(L, ra, value);
			return;
		}
		Table *mt = h->metatable;
		of = checknoTM(mt, TM_INDEX) ? NULL : field(mt, G(L)->tmname[TM_INDEX]);
		if (of == NULL) {
			if (mt != NULL) {
				mt->flags |= 1u << TM_INDEX; /* as luaT_gettm does */
			}
			setnilvalue(s2v(ra));
			return;
		}
		tag = LUA_VEMPTY;
	}
	TValue k;
	setsvalue(L, &k, key);
	finishget(L, ci, savedpc, ra, t, &k, tag);
}

/* t[key] := value (OP_SETTABLE, OP_SETI with the key in a register) */
EXPORT(wl_b_settable) void wl_b_settable(lua_State *L, CallInfo *ci, const Instruction *savedpc, const TValue *t, TValue *key, TValue *value) {
	int hres;
	if (ttisinteger(key)) {
		luaV_fastseti(t, ivalue(key), value, hres);
	} else {
		luaV_fastset(t, key, value, hres, luaH_pset);
	}
	if (hres == HOK) {
		luaV_finishfastset(L, t, value);
	} else {
		savestate(L, ci, savedpc);
		luaV_finishset(L, t, key, value, hres);
	}
}

/* t[key] := value for an integer key (OP_SETI) */
EXPORT(wl_b_seti) void wl_b_seti(lua_State *L, CallInfo *ci, const Instruction *savedpc, const TValue *t, int64_t key, TValue *value) {
	TValue k;
	setivalue(&k, key);
	wl_b_settable(L, ci, savedpc, t, &k, value);
}

/* t[key] := value for a short string key (OP_SETFIELD, OP_SETTABUP) */
EXPORT(wl_b_setfield) void wl_b_setfield(lua_State *L, CallInfo *ci, const Instruction *savedpc, const TValue *t, TValue *key, TValue *value) {
	int hres;
	luaV_fastset(t, tsvalue(key), value, hres, luaH_psetshortstr);
	if (hres == HOK) {
		luaV_finishfastset(L, t, value);
	} else {
		savestate(L, ci, savedpc);
		luaV_finishset(L, t, key, value, hres);
	}
}

/* The write barriers compiled code calls when the object is black, as luaC_barrier and luaC_barrierback check */
EXPORT(wl_b_barrier) void wl_b_barrier(lua_State *L, GCObject *o, const TValue *v) {
	luaC_barrier(L, o, v);
}

EXPORT(wl_b_barrierback) void wl_b_barrierback(lua_State *L, GCObject *t, const TValue *v) {
	luaC_barrierback(L, t, v);
}

/* ra := #rb (OP_LEN) */
EXPORT(wl_b_len) void wl_b_len(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, const TValue *rb) {
	savestate(L, ci, savedpc);
	luaV_objlen(L, ra, rb);
}

/* ra := ra .. ... .. ra+n-1 of strings and numbers (OP_CONCAT) */
EXPORT(wl_b_concat) int32_t wl_b_concat(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t n) {
	ci->u.l.savedpc = savedpc;
	L->top.p = ra + n;
	if (wl_join(L, n)) {
		luaC_condGC(L, (void)0, (void)0);
		return 1;
	}
	for (int32_t i = 0; i < n; i++) {
		if (!ttisstring(s2v(ra + i)) && !ttisnumber(s2v(ra + i))) {
			return 0;
		}
	}
	luaV_concat(L, n);
	luaC_condGC(L, (void)0, (void)0);
	return 1;
}

/* ra := {} (OP_NEWTABLE), with its array and hash sizes; returns the table */
EXPORT(wl_b_newtable) Table *wl_b_newtable(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, uint32_t hash, uint32_t array) {
	ci->u.l.savedpc = savedpc;
	L->top.p = ra + 1; /* correct top in case of emergency GC */
	Table *t = wl_newtable(L, ra, savedpc, array, hash);
	luaC_condGC(L, (void)0, (void)0);
	return t;
}

/* ra := closure of the function's nested prototype 'index' (OP_CLOSURE) */
EXPORT(wl_b_closure) void wl_b_closure(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t index) {
	LClosure *cl = ci_func(ci);
	ci->u.l.savedpc = savedpc;
	L->top.p = ci->top.p;
	wl_pushclosure(L, cl->p->p[index], cl->upvals, ci->func.p + 1, ra);
	L->top.p = ra + 1;
	luaC_condGC(L, (void)0, (void)0);
}

/* luaD_precall for a C function, or -1 to take the general way: a full stack, a hook, or no frame to reuse */
static int32_t callc(lua_State *L, StkId func, int nresults, lua_CFunction f) {
	CallInfo *ci = L->ci->next;
	if (ci == NULL || L->hookmask || L->stack_last.p - L->top.p <= LUA_MINSTACK) {
		return -1;
	}
	ci->func.p = func;
	ci->callstatus = (l_uint32)(nresults + 1) | CIST_C;
	ci->top.p = L->top.p + LUA_MINSTACK;
	L->ci = ci;
	int n = f(L);
	if (l_unlikely(L->status == LUA_YIELD)) {
		return 0;
	}
	if ((ci->callstatus & (CIST_TBC | CIST_NRESULTS)) == 2 && n > 0 && !L->hookmask) {
		/* luaD_poscall when the caller wants one result, as it mostly does */
		func = ci->func.p; /* the stack may have moved */
		setobjs2s(L, func, L->top.p - n);
		L->top.p = func + 1;
		L->ci = ci->previous;
	} else {
		luaD_poscall(L, ci, n);
	}
	return 1;
}

/*
** Calls the function at ra (OP_CALL), with b - 1 arguments (or up to the top when b is 0), leaving nresults results (all
** when -1). Returns BASE_YIELDED when it yielded, or BASE_CALLED for the interpreter to run a Lua function, now L->ci.
*/
EXPORT(wl_b_call) int32_t wl_b_call(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t b, int32_t nresults) {
	if (b != 0) {
		L->top.p = ra + b;
	}
	ci->u.l.savedpc = savedpc;
	ptrdiff_t at = savestack(L, ra); /* the collector can move the stack */
	const TValue *f = s2v(ra);
	if (ttisLclosure(f)) {
		CallInfo *called = enter(L, ra, nresults);
		if (called != NULL) {
			return runfunction(L, called);
		}
	} else if (ttislcf(f)) {
		int results = nresults <= 1 ? callknown(L, fvalue(f), ra, cast_int(L->top.p - ra) - 1) : 0;
		if (results != 0) {
			if (results == 1 && nresults == 1) {
				setnilvalue(s2v(restorestack(L, at)));
			}
			if (nresults < 0) {
				L->top.p = restorestack(L, at) + results - 1;
			}
			return 1;
		}
	}
	if (ttislcf(f) || ttisCclosure(f)) {
		int32_t done = callc(L, ra, nresults, ttislcf(f) ? fvalue(f) : clCvalue(f)->f);
		if (done >= 0) {
			return done == 0 ? BASE_YIELDED : 1;
		}
	}
	/* as OP_CALL does, kernels and __call included */
	CallInfo *called = luaD_precall(L, ra, nresults);
	if (called != NULL) {
		return canrun(L) ? runfunction(L, called) : BASE_CALLED;
	}
	if (l_unlikely(L->status == LUA_YIELD)) {
		return BASE_YIELDED;
	}
	return 1;
}

/* Tail calls the function at ra (OP_TAILCALL), returning what wl_b_call does, but BASE_RETURNED after a C function */
EXPORT(wl_b_tailcall) int32_t wl_b_tailcall(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t b, int32_t nparams1, int32_t close) {
	int delta = nparams1 ? ci->u.l.nextraargs + nparams1 : 0;
	if (b != 0) {
		L->top.p = ra + b;
	} else {
		b = cast_int(L->top.p - ra);
	}
	ci->u.l.savedpc = savedpc;
	if (close) {
		luaF_closeupval(L, ci->func.p + 1);
	}
	int n = luaD_pretailcall(L, ci, ra, b, delta);
	if (n < 0) {
		return L->status == LUA_YIELD ? BASE_YIELDED : BASE_CALLED;
	}
	ci->func.p -= delta;
	luaD_poscall(L, ci, n);
	return BASE_RETURNED;
}

/*
** Has the interpreter finish a function compiled in place of a call, from its instruction 'pc', now that it has a frame.
** Returns what wl_b_call does.
*/
EXPORT(wl_b_leave) int32_t wl_b_leave(lua_State *L, CallInfo *ci, int32_t pc) {
	const Instruction *code = ci_func(ci)->p->code + pc;
	L->wl_depth++;
	if (GET_OPCODE(*code) == OP_TAILCALL && !L->hookmask) {
		pc = wl_b_tailcall(L, ci, code + 1, ci->func.p + 1 + GETARG_A(*code), GETARG_B(*code), GETARG_C(*code), GETARG_k(*code));
	}
	return wl_b_finish(L, ci, pc);
}

/* Returns b - 1 values from ra, or up to the top when b is 0 (OP_RETURN) */
EXPORT(wl_b_return) void wl_b_return(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t b, int32_t nparams1, int32_t close) {
	int n = b != 0 ? b - 1 : cast_int(L->top.p - ra);
	ci->u.l.savedpc = savedpc;
	if (close) {
		ptrdiff_t at = savestack(L, ra);
		ci->u2.nres = n;
		if (L->top.p < ci->top.p) {
			L->top.p = ci->top.p;
		}
		luaF_close(L, ci->func.p + 1, CLOSEKTOP, 1);
		ra = restorestack(L, at);
	}
	if (nparams1) {
		ci->func.p -= ci->u.l.nextraargs + nparams1;
	}
	L->top.p = ra + n;
	luaD_poscall(L, ci, n);
}

/* Closes upvalues and variables from ra up (OP_CLOSE) */
EXPORT(wl_b_close) void wl_b_close(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra) {
	savestate(L, ci, savedpc);
	luaF_close(L, ra, LUA_OK, 1);
}

/* Sets up a vararg function's frame (OP_VARARGPREP) */
EXPORT(wl_b_varargprep) void wl_b_varargprep(lua_State *L, CallInfo *ci, const Instruction *savedpc) {
	ci->u.l.savedpc = savedpc;
	luaT_adjustvarargs(L, ci, ci_func(ci)->p);
}

/* ra, ... := the extra arguments, n of them or all when -1 (OP_VARARG) */
EXPORT(wl_b_vararg) void wl_b_vararg(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t n, int32_t vatab) {
	savestate(L, ci, savedpc);
	luaT_getvarargs(L, ci, ra, n, vatab);
}

/* The n values after ra (up to the top when 0) go in the table at ra, after its first 'last' items (OP_SETLIST) */
EXPORT(wl_b_setlist) void wl_b_setlist(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, uint32_t n, uint32_t last) {
	Table *h = hvalue(s2v(ra));
	/* with values from a call or ..., whose number the array was made with a guess at */
	int guessed = n == 0;
	if (guessed) {
		n = cast_uint(L->top.p - ra) - 1;
	} else {
		L->top.p = ci->top.p;
	}
	ci->u.l.savedpc = savedpc;
	last += n;
	if (last > h->asize || (guessed && last != h->asize)) {
		luaH_resizearray(L, h, last);
	}
	for (; n > 0; n--) {
		TValue *val = s2v(ra + n);
		obj2arr(h, last - 1, val);
		last--;
		luaC_barrierback(L, obj2gco(h), val);
	}
}

/* Prepares a generic for loop (OP_TFORPREP) */
EXPORT(wl_b_tforprep) void wl_b_tforprep(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra) {
	TValue closing;
	setobj(L, &closing, s2v(ra + 3));
	setobjs2s(L, ra + 3, ra + 2);
	setobj2s(L, ra + 2, &closing);
	savestate(L, ci, savedpc);
	luaF_newtbcupval(L, ra + 2);
}

/* Marks the variable at ra to be closed (OP_TBC) */
EXPORT(wl_b_tbc) void wl_b_tbc(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra) {
	savestate(L, ci, savedpc);
	luaF_newtbcupval(L, ra);
}

/* A dense fill from 1 to n, with a constant or (when value is NULL) the index. */
EXPORT(wl_b_fill) int32_t wl_b_fill(lua_State *L, Table *t, lua_Integer n, const TValue *value) {
	if (n < 1 || n > t->asize || t->metatable != NULL) {
		return 0;
	}
	if (value == NULL) {
		for (unsigned i = 0; i < (unsigned)n; i++) {
			getArrVal(t, i)->i = i + 1;
		}
		memset(getArrTag(t, 0), LUA_VNUMINT, (size_t)n);
	} else {
		if (!ttisboolean(value) && !ttisnil(value)) {
			for (unsigned i = 0; i < (unsigned)n; i++) {
				*getArrVal(t, i) = valraw(value);
			}
		}
		memset(getArrTag(t, 0), rawtt(value), (size_t)n);
		luaC_barrierback(L, obj2gco(t), value);
	}
	return 1;
}

/* Prepares a numeric for loop (OP_FORPREP), returning whether to skip it */
EXPORT(wl_b_forprep) int32_t wl_b_forprep(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra) {
	savestate(L, ci, savedpc);
	return wl_forprep(L, ra);
}

/* Steps a for loop whose type isn't known (OP_FORLOOP), returning whether to go round again */
EXPORT(wl_b_forloop) int32_t wl_b_forloop(lua_State *L, StkId ra) {
	if (!ttisinteger(s2v(ra + 1))) {
		return wl_floatforloop(L, ra);
	}
	lua_Unsigned left = l_castS2U(ivalue(s2v(ra)));
	if (left == 0) {
		return 0;
	}
	chgivalue(s2v(ra), l_castU2S(left - 1));
	chgivalue(s2v(ra + 2), intop(+, ivalue(s2v(ra + 2)), ivalue(s2v(ra + 1))));
	return 1;
}

/* Calls a generic for loop's iterator, as OP_TFORCALL does without the patch */
static int32_t calliterator(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t c) {
	setobjs2s(L, ra + 5, ra + 3);
	setobjs2s(L, ra + 4, ra + 1);
	setobjs2s(L, ra + 3, ra);
	return wl_b_call(L, ci, savedpc, ra + 3, 3, c);
}

/*
** Addresses compiled code compares and loads from, which src/aot/link.ts reads out of these functions: what ipairs returns
** first, and the library functions it does in place of a call
*/
#define ADDRESS(name, what) \
	EXPORT(wl_b_at_##name) \
	int32_t wl_b_at_##name(void) { \
		return (int32_t)(intptr_t)(what); \
	}
ADDRESS(ipairs, wl_ipairsaux)
ADDRESS(next, wl_next)
ADDRESS(type, wl_type)
ADDRESS(setmetatable, wl_setmetatable)
ADDRESS(floor, wl_floor)
ADDRESS(ceil, wl_ceil)
ADDRESS(abs, wl_abs)
ADDRESS(sqrt, wl_sqrt)
ADDRESS(max, wl_max)
ADDRESS(min, wl_min)
ADDRESS(byte, wl_byte)
ADDRESS(insert, wl_tinsert)
ADDRESS(typenames, typenames)

/* Steps a generic for loop (OP_TFORCALL), over tables as the lvm.c patch does in place of calling next or the ipairs iterator */
EXPORT(wl_b_tforcall) int32_t wl_b_tforcall(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t c) {
	if (!ttislcf(s2v(ra)) || !ttistable(s2v(ra + 1))) {
		return calliterator(L, ci, savedpc, ra, c);
	}
	lua_CFunction f = fvalue(s2v(ra));
	Table *t = hvalue(s2v(ra + 1));
	if (f == wl_ipairsaux && ttisinteger(s2v(ra + 3))) {
		lua_Integer n = intop(+, ivalue(s2v(ra + 3)), 1);
		lu_byte tag;
		luaH_fastgeti(t, n, s2v(ra + 4), tag);
		if (!tagisempty(tag)) {
			setivalue(s2v(ra + 3), n);
		} else if (fasttm(L, t->metatable, TM_INDEX) == NULL) {
			setnilvalue(s2v(ra + 3));
		} else {
			return calliterator(L, ci, savedpc, ra, c);
		}
	} else if (f == wl_next) {
		ci->u.l.savedpc = savedpc; /* an invalid key raises an error */
		if (!luaH_next(L, t, ra + 3)) {
			setnilvalue(s2v(ra + 3));
		}
	} else {
		return calliterator(L, ci, savedpc, ra, c);
	}
	for (int32_t k = 2; k < c; k++) {
		setnilvalue(s2v(ra + 3 + k));
	}
	return 1;
}

/* a == b (OP_EQ, OP_EQK) without metamethods: 0 or 1, or 2 when __eq may decide */
EXPORT(wl_b_eq) int32_t wl_b_eq(lua_State *L, const TValue *a, const TValue *b) {
	if (ttypetag(a) == ttypetag(b) && (ttistable(a) || ttisfulluserdata(a)) && gcvalue(a) != gcvalue(b)) {
		Table *ma = ttistable(a) ? hvalue(a)->metatable : uvalue(a)->metatable;
		Table *mb = ttistable(b) ? hvalue(b)->metatable : uvalue(b)->metatable;
		if (fasttm(L, ma, TM_EQ) != NULL || fasttm(L, mb, TM_EQ) != NULL) {
			return 2;
		}
	}
	return luaV_equalobj(NULL, a, b);
}

/* a < b, or a <= b when le, for numbers and strings (OP_LT, OP_LE): 0 or 1, or 2 when a metamethod may decide */
EXPORT(wl_b_lt) int32_t wl_b_lt(lua_State *L, const TValue *a, const TValue *b, int32_t le) {
	if ((ttisnumber(a) && ttisnumber(b)) || (ttisstring(a) && ttisstring(b))) {
		return le ? luaV_lessequal(L, a, b) : luaV_lessthan(L, a, b);
	}
	return 2;
}
