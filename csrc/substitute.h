/* string.gsub with a single bracket class and a plain replacement table, for lstrlib.c. */
#include "lgc.h"
#include "lstate.h"
#include "lstring.h"
#include "ltable.h"

static int wl_substitute(MatchState *ms, const char *p, lua_Integer limit) {
	lua_State *L = ms->L;
	Table *t = hvalue(s2v(L->ci->func.p + 3));
	if (*p != '[' || t->metatable != NULL || sizenode(t) > 256 || classend(ms, p) != ms->p_end) {
		return 0;
	}

	/* Only live nodes have keys the collector still keeps. Leave conversions and errors to add_value. */
	const unsigned *bits = wl_set(ms, p, ms->p_end - 1);
	TString *replace[256] = {0};
	for (unsigned i = 0; i < sizenode(t); i++) {
		Node *node = gnode(t, i);
		if (l_isfalse(gval(node)) || !keyisshrstr(node) || keystrval(node)->shrlen != 1) {
			continue;
		}
		int c = cast_uchar(*getshrstr(keystrval(node)));
		if (wl_inset(bits, c)) {
			if (!ttisstring(gval(node))) {
				return 0;
			}
			replace[c] = tsvalue(gval(node));
		}
	}

	/* Count every match, even when a missing or false entry keeps the original byte. */
	size_t size = ms->src_end - ms->src_init;
	lua_Integer count = 0;
	const char *end = ms->src_init;
	int changed = 0;
	while (end < ms->src_end && count < limit) {
		int c = cast_uchar(*end++);
		if (wl_inset(bits, c)) {
			count++;
			if (replace[c] != NULL) {
				size--;
				size_t len = tsslen(replace[c]);
				if (len > MAX_SIZE - sizeof(TString) - size) {
					return 0;
				}
				size += len;
				changed = 1;
			}
		}
	}
	if (!changed) {
		lua_pushvalue(L, 1);
	} else {
		/* The plain table roots the strings until the result is complete, with no callbacks between passes. */
		char buf[LUAI_MAXSHORTLEN];
		TString *result = size > sizeof(buf) ? luaS_createlngstrobj(L, size) : NULL;
		char *out = result ? getlngstr(result) : buf;
		for (const char *s = ms->src_init; s < end; s++) {
			TString *value = replace[cast_uchar(*s)];
			if (value == NULL) {
				*out++ = *s;
			} else {
				size_t len = tsslen(value);
				memcpy(out, getstr(value), len);
				out += len;
			}
		}
		memcpy(out, end, ms->src_end - end);
		if (result == NULL) {
			result = luaS_newlstr(L, buf, size);
		}
		setsvalue2s(L, L->top.p, result);
		L->top.p++;
		luaC_checkGC(L);
	}
	lua_pushinteger(L, count);
	return 1;
}
