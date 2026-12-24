/*
** table.sort (the patch to ltablib.c in scripts/build-wasm.ts). Without a comparison function, an array of only integers,
** only floats or only strings is sorted as C values rather than through the Lua stack, as no Lua code can run while
** comparing those. The rest is ltablib.c's to sort, with the steps at the end of this file.
*/
#include <stdlib.h>
#include <string.h>

#include "lua.h"

#include "ldo.h"
#include "lgc.h"
#include "lobject.h"
#include "lstate.h"
#include "ltable.h"
#include "lvm.h"

/* Runs this short are sorted by insertion before merging */
#define RUN 8

/* A bottom-up merge sort, which has no slow case for a caller to provoke: sorts a, using b, which is as long */
#define DEFINE_SORT(name, type, less) \
	static void name(lua_State *L, type *a, type *b, size_t n) { \
		(void)L; \
		for (size_t start = 0; start < n; start += RUN) { \
			size_t end = n - start < RUN ? n : start + RUN; \
			for (size_t i = start + 1; i < end; i++) { \
				type value = a[i]; \
				size_t j = i; \
				for (; j > start && less(value, a[j - 1]); j--) { \
					a[j] = a[j - 1]; \
				} \
				a[j] = value; \
			} \
		} \
		type *to = a; \
		for (size_t width = RUN; width < n; width *= 2) { \
			type *from = to; \
			to = from == a ? b : a; \
			for (size_t start = 0; start < n; start += 2 * width) { \
				size_t middle = n - start < width ? n : start + width; \
				size_t end = n - middle < width ? n : middle + width; \
				size_t left = start; \
				size_t right = middle; \
				for (size_t k = start; k < end; k++) { \
					if (left < middle && (right >= end || !less(from[right], from[left]))) { \
						to[k] = from[left++]; \
					} else { \
						to[k] = from[right++]; \
					} \
				} \
			} \
		} \
		if (to != a) { \
			memcpy((void *)a, (const void *)to, n * sizeof(type)); \
		} \
	}

static int stringless(lua_State *L, TString *a, TString *b) {
	TValue left;
	TValue right;
	setsvalue(L, &left, a);
	setsvalue(L, &right, b);
	return luaV_lessthan(L, &left, &right);
}

#define NUMBER_LESS(a, b) ((a) < (b))
#define STRING_LESS(a, b) stringless(L, (a), (b))

DEFINE_SORT(sortintegers, lua_Integer, NUMBER_LESS)
DEFINE_SORT(sortfloats, lua_Number, NUMBER_LESS)
DEFINE_SORT(sortstrings, TString *, STRING_LESS)

/* Copies the array's values out, sorts them and copies them back; the same values stay in the table, so no barrier */
#define SORT_ARRAY(sort, type, read, field, wrap) \
	do { \
		type *values = (type *)buffer; \
		for (unsigned i = 0; i < n; i++) { \
			values[i] = read(getArrVal(t, i)); \
		} \
		sort(L, values, values + n, n); \
		for (unsigned i = 0; i < n; i++) { \
			getArrVal(t, i)->field = wrap(values[i]); \
		} \
	} while (0)

#define READ_INTEGER(v) ((v)->i)
#define READ_FLOAT(v) ((v)->n)
#define READ_STRING(v) gco2ts((v)->gc)

/* Sorts the first count items of the table at stack index 1, or returns 0 with nothing changed for the general way */
int wl_sortplain(lua_State *L, lua_Integer count) {
	const TValue *o = s2v(L->ci->func.p + 1);
	if (!ttistable(o) || hvalue(o)->metatable != NULL || count > (lua_Integer)hvalue(o)->asize) {
		return 0;
	}
	Table *t = hvalue(o);
	unsigned n = (unsigned)count;
	lu_byte tag = *getArrTag(t, 0);
	int strings = novariant(tag) == LUA_TSTRING;
	if (!strings && tag != LUA_VNUMINT && tag != LUA_VNUMFLT) {
		return 0;
	}
	for (unsigned i = 0; i < n; i++) {
		/* one tag for all, so only values move; and NaN has no order, which the general way may report */
		if (*getArrTag(t, i) != tag || (tag == LUA_VNUMFLT && luai_numisnan(getArrVal(t, i)->n))) {
			return 0;
		}
	}
	/* not a userdata: allocating one may collect garbage, whose finalizers could change the table */
	void *buffer = malloc((size_t)n * 2 * sizeof(Value));
	if (buffer == NULL) {
		return 0;
	}
	if (strings) {
		SORT_ARRAY(sortstrings, TString *, READ_STRING, gc, obj2gco);
	} else if (tag == LUA_VNUMINT) {
		SORT_ARRAY(sortintegers, lua_Integer, READ_INTEGER, i, );
	} else {
		SORT_ARRAY(sortfloats, lua_Number, READ_FLOAT, n, );
	}
	free(buffer);
	return 1;
}

/* lua_geti(L, 1, i) in table.sort, whose table is at stack index 1 */
void wl_sortget(lua_State *L, lua_Integer i) {
	const TValue *o = s2v(L->ci->func.p + 1);
	if (ttistable(o)) {
		lu_byte tag;
		luaH_fastgeti(hvalue(o), i, s2v(L->top.p), tag);
		if (!tagisempty(tag)) {
			L->top.p++;
			return;
		}
	}
	lua_geti(L, 1, i);
}

/* lua_seti(L, 1, i) in table.sort */
void wl_sortset(lua_State *L, lua_Integer i) {
	const TValue *o = s2v(L->ci->func.p + 1);
	TValue *value = s2v(L->top.p - 1);
	int done;
	luaV_fastseti(o, i, value, done);
	if (done == HOK) {
		luaV_finishfastset(L, o, value);
		L->top.p--;
	} else {
		lua_seti(L, 1, i);
	}
}

/* Whether table.sort's function, at stack index 2, says the value at index a goes before the one at b, both from the top */
int wl_sortless(lua_State *L, int a, int b) {
	StkId top = L->top.p;
	setobjs2s(L, top, L->ci->func.p + 2);
	setobjs2s(L, top + 1, top + a);
	setobjs2s(L, top + 2, top + b);
	L->top.p = top + 3;
	luaD_callnoyield(L, top, 1);
	L->top.p--;
	return !l_isfalse(s2v(L->top.p));
}
