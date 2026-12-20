/*
** Runs Lua functions compiled ahead of time to straight wasm (src/aot/baseline.ts), from the project's kernels.wasm.
**
** Compiled code does what the interpreter would, an instruction at a time, on the same Lua stack, but only along each
** instruction's common path. Anything else (a metamethod, an error, a call to a Lua function, an instruction it
** doesn't compile) returns the instruction's index, and the interpreter runs the function from there. The interpreter
** calls back in at a function's start, after calls and at loop back-edges (the patch to lvm.c in
** scripts/build-wasm.ts). The helpers here are the parts compiled code calls rather than inlines, each returning 0,
** with nothing changed, when the interpreter should run the instruction instead.
*/
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "lua.h"
#include "lauxlib.h"

#include "ldebug.h"
#include "ldo.h"
#include "lfunc.h"
#include "lgc.h"
#include "lobject.h"
#include "lstate.h"
#include "lstring.h"
#include "ltable.h"
#include "ltm.h"
#include "lvm.h"

#define EXPORT(name) __attribute__((export_name(#name)))

/* a prototype flag lobject.h leaves free (aot.c has 0x80), set on prototypes with compiled code */
#define WL_PF_BASE 0x40

/* what compiled code returns when a C function it called yielded by returning (see the ldo.c patch) */
#define BASE_YIELDED (-1)
/* compiled code's result when it called a Lua function, which the interpreter runs from its start */
#define BASE_CALLED (-2)

/* lvm.c's limit on __index chains */
#define MAXTAGLOOP 2000

/* the layout src/aot/baseline.ts compiles against */
_Static_assert(sizeof(StackValue) == 16 && offsetof(TValue, tt_) == 8, "TValue");
_Static_assert(offsetof(CallInfo, func) == 0 && offsetof(CallInfo, u.l.savedpc) == 16 && offsetof(CallInfo, u.l.trap) == 20, "CallInfo");
_Static_assert(offsetof(LClosure, p) == 12 && offsetof(LClosure, upvals) == 16, "LClosure");
_Static_assert(offsetof(Proto, k) == 48 && offsetof(Proto, code) == 52, "Proto");
_Static_assert(offsetof(UpVal, v) == 8, "UpVal");
_Static_assert(offsetof(GCObject, marked) == 5, "GCObject");
_Static_assert(offsetof(TString, shrlen) == 7 && offsetof(TString, hash) == 8 && offsetof(TString, u.lnglen) == 12, "TString");
_Static_assert(offsetof(Table, lsizenode) == 7 && offsetof(Table, asize) == 8 && offsetof(Table, array) == 12 && offsetof(Table, node) == 16 && offsetof(Table, metatable) == 20, "Table");
_Static_assert(sizeof(Node) == 24 && offsetof(Node, u.key_tt) == 9 && offsetof(Node, u.next) == 12 && offsetof(Node, u.key_val) == 16, "Node");
_Static_assert(sizeof(unsigned) == 4, "lenhint size");
_Static_assert(BLACKBIT == 5 && WHITEBITS == 0x18, "GC colors");
_Static_assert(LUA_VSHRSTR == 0x04 && LUA_VLNGSTR == 0x14 && LUA_VTABLE == 0x05 && BIT_ISCOLLECTABLE == 0x40, "tags");
_Static_assert(((PF_VAHID | PF_VATAB | PF_FIXED | 0x80) & WL_PF_BASE) == 0, "WL_PF_BASE is free");

typedef int32_t (*Compiled)(lua_State *L, CallInfo *ci, int32_t pc);

/* lvm.c's own steps, which its patch exports */
int wl_forprep(lua_State *L, StkId ra);
int wl_floatforloop(lua_State *L, StkId ra);
void wl_pushclosure(lua_State *L, Proto *p, UpVal **encup, StkId base, StkId ra);
int wl_next(lua_State *L);
int wl_ipairsaux(lua_State *L);
int wl_int2str(char *buff, lua_Integer i);

lua_State *wl_main_state(void);

/* compiled functions by prototype, in an open-addressed table */
typedef struct {
	const Proto *proto;
	Compiled fn;
} Entry;

static Entry *entries;
static size_t capacity;
static size_t count;
static int32_t runs;

static size_t slot(const Proto *p) {
	return ((uintptr_t)p >> 3) * 2654435761u;
}

static Compiled lookup(const Proto *p) {
	static const Proto *last;
	static Compiled lastfn;
	/* bytecode keeps a prototype's flags, so load() can make a flagged prototype when nothing is attached */
	if (capacity == 0) {
		return NULL;
	}
	if (p == last) {
		return lastfn;
	}
	for (size_t i = slot(p) & (capacity - 1);; i = (i + 1) & (capacity - 1)) {
		if (entries[i].proto == p || entries[i].proto == NULL) {
			last = p;
			lastfn = entries[i].fn;
			return lastfn;
		}
	}
}

static int insert(const Proto *p, Compiled fn) {
	if ((count + 1) * 2 > capacity) {
		size_t size = capacity == 0 ? 16 : capacity * 2;
		Entry *grown = calloc(size, sizeof(Entry));
		if (grown == NULL) {
			return 0;
		}
		Entry *old = entries;
		size_t oldcapacity = capacity;
		entries = grown;
		capacity = size;
		count = 0;
		for (size_t i = 0; i < oldcapacity; i++) {
			if (old[i].proto != NULL) {
				insert(old[i].proto, old[i].fn);
			}
		}
		free(old);
	}
	size_t i = slot(p) & (capacity - 1);
	while (entries[i].proto != NULL && entries[i].proto != p) {
		i = (i + 1) & (capacity - 1);
	}
	if (entries[i].proto == NULL) {
		count++;
	}
	entries[i].proto = p;
	entries[i].fn = fn;
	return 1;
}

/*
** For luaV_execute, with ci->u.l.savedpc at the next instruction to run: runs compiled code from there, leaving savedpc
** where the interpreter goes on. Returns 1 when a C function yielded, so luaV_execute returns as OP_CALL would, and 2
** when it called a Lua function, now L->ci, for luaV_execute to start.
*/
int wl_base_run(lua_State *L, CallInfo *ci) {
	const Proto *p = ci_func(ci)->p;
	Compiled fn = lookup(p);
	if (fn == NULL) {
		return 0;
	}
	runs++;
	int32_t pc = fn(L, ci, (int32_t)(ci->u.l.savedpc - p->code));
	if (pc == BASE_YIELDED) {
		return 1;
	}
	if (pc == BASE_CALLED) {
		return 2;
	}
	ci->u.l.savedpc = p->code + pc;
	return 0;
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
	/* the prototype must outlive its entry, which a freed one's address could otherwise reach */
	luaL_ref(L, LUA_REGISTRYINDEX);
	lua_pop(L, 1);
	for (int32_t i = 0; i < depth; i++) {
		if (path[i] < 0 || path[i] >= p->sizep) {
			return 0;
		}
		p = p->p[path[i]];
	}
	/* function pointers are table indices in wasm */
	if (!insert(p, (Compiled)(uintptr_t)fn)) {
		return 0;
	}
	p->flag |= WL_PF_BASE;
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

/* A table's value for a key that has none, unless __index has something to say */
/* ra := t[key] for a key t lacks, through __index tables as luaV_finishget goes, or 0 where that would call a function */
static int absent(lua_State *L, Table *t, const TValue *key, StkId ra) {
	for (int loop = 0; loop < MAXTAGLOOP; loop++) {
		const TValue *tm = fasttm(L, t->metatable, TM_INDEX);
		if (tm == NULL) {
			setnilvalue(s2v(ra));
			return 1;
		}
		if (!ttistable(tm)) {
			return 0;
		}
		t = hvalue(tm);
		TValue value;
		lu_byte tag = luaH_get(t, key, &value);
		if (!tagisempty(tag)) {
			setobj2s(L, ra, &value);
			return 1;
		}
	}
	return 0;
}

/* ra := v[key] for a value other than a table, such as a string's method, when its __index is a table */
static int indexed(lua_State *L, const TValue *v, const TValue *key, StkId ra) {
	const TValue *tm = luaT_gettmbyobj(L, v, TM_INDEX);
	if (!ttistable(tm)) {
		return 0;
	}
	TValue value;
	lu_byte tag = luaH_get(hvalue(tm), key, &value);
	if (tagisempty(tag)) {
		return absent(L, hvalue(tm), key, ra);
	}
	setobj2s(L, ra, &value);
	return 1;
}

/* ra := t[key] (OP_GETTABLE) */
EXPORT(wl_b_gettable) int32_t wl_b_gettable(lua_State *L, StkId ra, const TValue *t, const TValue *key) {
	TValue value;
	lu_byte tag;
	if (!ttistable(t)) {
		return indexed(L, t, key, ra);
	}
	if (ttisinteger(key)) {
		luaH_fastgeti(hvalue(t), ivalue(key), &value, tag);
	} else {
		tag = luaH_get(hvalue(t), key, &value);
	}
	if (tagisempty(tag)) {
		return absent(L, hvalue(t), key, ra);
	}
	setobj2s(L, ra, &value);
	return 1;
}

/* ra := t[key] for an integer key (OP_GETI) */
EXPORT(wl_b_geti) int32_t wl_b_geti(lua_State *L, StkId ra, const TValue *t, int64_t key) {
	TValue k;
	setivalue(&k, key);
	return wl_b_gettable(L, ra, t, &k);
}

/* ra := t[key] for a short string key (OP_GETFIELD, OP_GETTABUP, OP_SELF) */
EXPORT(wl_b_getfield) int32_t wl_b_getfield(lua_State *L, StkId ra, const TValue *t, TString *key) {
	TValue value;
	TValue k;
	if (!ttistable(t)) {
		setsvalue(L, &k, key);
		return indexed(L, t, &k, ra);
	}
	lu_byte tag = luaH_getshortstr(hvalue(t), key, &value);
	if (tagisempty(tag)) {
		setsvalue(L, &k, key);
		return absent(L, hvalue(t), &k, ra);
	}
	setobj2s(L, ra, &value);
	return 1;
}

/* t[key] := value, for a table, without its __newindex (luaV_finishset's table case) */
static int finishset(lua_State *L, CallInfo *ci, const Instruction *savedpc, const TValue *t, TValue *key, TValue *value, int hres) {
	if (hres == HOK) {
		luaV_finishfastset(L, t, value);
		return 1;
	}
	Table *h = hvalue(t);
	/* a nil or NaN key raises an error the interpreter words */
	if (ttisnil(key) || (ttisfloat(key) && luai_numisnan(fltvalue(key))) || fasttm(L, h->metatable, TM_NEWINDEX) != NULL) {
		return 0;
	}
	savestate(L, ci, savedpc);
	sethvalue2s(L, L->top.p, h); /* anchor 't' */
	L->top.p++;
	luaH_finishset(L, h, key, value, hres);
	L->top.p--;
	invalidateTMcache(h);
	luaC_barrierback(L, obj2gco(h), value);
	return 1;
}

/* t[key] := value (OP_SETTABLE, OP_SETI with the key in a register) */
EXPORT(wl_b_settable) int32_t wl_b_settable(lua_State *L, CallInfo *ci, const Instruction *savedpc, const TValue *t, TValue *key, TValue *value) {
	int hres;
	if (!ttistable(t)) {
		return 0;
	}
	if (ttisinteger(key)) {
		luaH_fastseti(hvalue(t), ivalue(key), value, hres);
	} else {
		hres = luaH_pset(hvalue(t), key, value);
	}
	return finishset(L, ci, savedpc, t, key, value, hres);
}

/* t[key] := value for an integer key (OP_SETI) */
EXPORT(wl_b_seti) int32_t wl_b_seti(lua_State *L, CallInfo *ci, const Instruction *savedpc, const TValue *t, int64_t key, TValue *value) {
	TValue k;
	setivalue(&k, key);
	return wl_b_settable(L, ci, savedpc, t, &k, value);
}

/* t[key] := value for a short string key (OP_SETFIELD, OP_SETTABUP) */
EXPORT(wl_b_setfield) int32_t wl_b_setfield(lua_State *L, CallInfo *ci, const Instruction *savedpc, const TValue *t, TValue *key, TValue *value) {
	if (!ttistable(t)) {
		return 0;
	}
	int hres = luaH_psetshortstr(hvalue(t), tsvalue(key), value);
	return finishset(L, ci, savedpc, t, key, value, hres);
}

/* The write barriers compiled code calls when the object is black, as luaC_barrier and luaC_barrierback check */
EXPORT(wl_b_barrier) void wl_b_barrier(lua_State *L, GCObject *o, const TValue *v) {
	luaC_barrier(L, o, v);
}

EXPORT(wl_b_barrierback) void wl_b_barrierback(lua_State *L, GCObject *t, const TValue *v) {
	luaC_barrierback(L, t, v);
}

/* ra := #rb for a table without __len (OP_LEN; compiled code does strings) */
EXPORT(wl_b_len) int32_t wl_b_len(lua_State *L, StkId ra, const TValue *rb) {
	if (!ttistable(rb) || fasttm(L, hvalue(rb)->metatable, TM_LEN) != NULL) {
		return 0;
	}
	setivalue(s2v(ra), l_castU2S(luaH_getn(L, hvalue(rb))));
	return 1;
}

/* ra := ra .. ... .. ra+n-1 of strings and numbers (OP_CONCAT) */
EXPORT(wl_b_concat) int32_t wl_b_concat(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t n) {
	/* short string .. integer is common in loops and avoids luaV_concat's general dispatch */
	if (n == 2 && ttisshrstring(s2v(ra)) && ttisinteger(s2v(ra + 1))) {
		TString *ts = tsvalue(s2v(ra));
		size_t l1 = (size_t)ts->shrlen;
		char buff[LUAI_MAXSHORTLEN + 24];
		memcpy(buff, getshrstr(ts), l1);
		size_t l2 = (size_t)wl_int2str(buff + l1, ivalue(s2v(ra + 1)));
		size_t len = l1 + l2;
		if (len <= LUAI_MAXSHORTLEN) {
			ci->u.l.savedpc = savedpc;
			L->top.p = ra + 2;
			setsvalue2s(L, ra, luaS_newlstr(L, buff, len));
			luaC_condGC(L, (void)0, (void)0);
			return 1;
		}
	}
	for (int32_t i = 0; i < n; i++) {
		if (!ttisstring(s2v(ra + i)) && !ttisnumber(s2v(ra + i))) {
			return 0;
		}
	}
	ci->u.l.savedpc = savedpc;
	L->top.p = ra + n;
	luaV_concat(L, n);
	luaC_condGC(L, (void)0, (void)0);
	return 1;
}

/* ra := {} (OP_NEWTABLE), with its array and hash sizes */
EXPORT(wl_b_newtable) void wl_b_newtable(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, uint32_t hash, uint32_t array) {
	ci->u.l.savedpc = savedpc;
	L->top.p = ra + 1; /* correct top in case of emergency GC */
	Table *t = luaH_new(L);
	sethvalue2s(L, ra, t);
	if (hash != 0 || array != 0) {
		luaH_resize(L, t, array, hash);
	}
	luaC_condGC(L, (void)0, (void)0);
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

/*
** Calls the C function at ra (OP_CALL), with b - 1 arguments (or up to the top when b is 0), leaving nresults results
** (all when -1), or prepares the call of a Lua function, returning BASE_CALLED. Returns BASE_YIELDED when it yielded.
*/
EXPORT(wl_b_call) int32_t wl_b_call(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t b, int32_t nresults) {
	if (b != 0) {
		L->top.p = ra + b;
	}
	ci->u.l.savedpc = savedpc;
	/* as OP_CALL does, kernels and __call included */
	if (luaD_precall(L, ra, nresults) != NULL) {
		return BASE_CALLED;
	}
	if (l_unlikely(L->status == LUA_YIELD)) {
		return BASE_YIELDED;
	}
	return 1;
}

/* Prepares a numeric for loop (OP_FORPREP), returning whether to skip it */
EXPORT(wl_b_forprep) int32_t wl_b_forprep(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra) {
	savestate(L, ci, savedpc);
	return wl_forprep(L, ra);
}

/* Steps a float for loop (OP_FORLOOP), returning whether to go round again */
EXPORT(wl_b_floatforloop) int32_t wl_b_floatforloop(lua_State *L, StkId ra) {
	return wl_floatforloop(L, ra);
}

/* Steps pairs and ipairs loops over tables (OP_TFORCALL), as the lvm.c patch does in place of calling next or the ipairs iterator */
EXPORT(wl_b_tforcall) int32_t wl_b_tforcall(lua_State *L, CallInfo *ci, const Instruction *savedpc, StkId ra, int32_t c) {
	if (!ttislcf(s2v(ra)) || !ttistable(s2v(ra + 1))) {
		return 0;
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
			return 0;
		}
	} else if (f == wl_next) {
		ci->u.l.savedpc = savedpc; /* an invalid key raises an error */
		if (!luaH_next(L, t, ra + 3)) {
			setnilvalue(s2v(ra + 3));
		}
	} else {
		return 0;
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
