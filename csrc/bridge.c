/*
** The bridge between the Lua VM and its JavaScript host (src/runtime/lua-vm.ts).
**
** Values cross through a stack the host keeps: C pushes Lua values onto it with
** the push_* imports and pops host values off it into Lua. JavaScript objects stay
** in the host and Lua holds them as JsRef userdata, by id. Lua functions given to
** JavaScript stay in the Lua registry and the host holds them by reference.
**
** Every call from JavaScript into Lua runs on its own thread (coroutine), so Lua can
** wait on a JavaScript promise by yielding the AWAIT marker and the promise; the host
** resumes the thread once the promise settles.
*/
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <wasi/api.h>

#include "lauxlib.h"
#include "lua.h"
#include "lualib.h"

#include "lgc.h"
#include "lobject.h"
#include "lstate.h"

#define EXPORT(name) __attribute__((export_name(#name)))
#define IMPORT(name) __attribute__((import_module("workers_lua"), import_name(#name)))

/* Host value kinds, as top_type() reports them */
enum {
	JS_NIL = 0, /* undefined or null */
	JS_BOOLEAN = 1,
	JS_NUMBER = 2,
	JS_STRING = 3,
	JS_OBJECT = 4, /* any other object, symbol or bigint */
	JS_LUA_FUNCTION = 5, /* a Lua function the host was given */
	JS_THENABLE = 6,
	JS_FUNCTION = 7,
	/* the function get_ref_key() was told the object last gave, which Lua still holds */
	JS_SAME = 8,
	/*
	** A result handed over without the host stack: one of the kinds above, with JS_INLINE set and above the low 8
	** bits a boolean's value, a string's length (its bytes, or a number's double, in the scratch buffer), a ref's id
	** or a Lua function's registry index.
	*/
	JS_INLINE = 0x10,
	JS_KIND = 0x0f,
};

IMPORT(push_undefined) void js_push_undefined(void);
IMPORT(push_null) void js_push_null(void);
IMPORT(push_boolean) void js_push_boolean(int32_t value);
IMPORT(push_number) void js_push_number(double value);
IMPORT(push_string) void js_push_string(const char *s, size_t len);
IMPORT(push_bytes) void js_push_bytes(const char *s, size_t len);
IMPORT(push_ref) void js_push_ref(int32_t id);
IMPORT(push_function) void js_push_function(int32_t ref);
IMPORT(push_object) void js_push_object(void);
IMPORT(push_array) void js_push_array(void);
IMPORT(push_global) void js_push_global(void);
/* [object, key, value] -> [object] */
IMPORT(set_property) void js_set_property(void);
/* [array, value] -> [array] */
IMPORT(append) void js_append(void);

/* How many values the host stack holds, and dropping those above a height */
IMPORT(height) int32_t js_height(void);
IMPORT(truncate) void js_truncate(int32_t height);

IMPORT(top_type) int32_t js_top_type(void);
IMPORT(pop) void js_pop(void);
IMPORT(pop_boolean) int32_t js_pop_boolean(void);
IMPORT(pop_number) double js_pop_number(void);
IMPORT(pop_ref) int32_t js_pop_ref(void);
IMPORT(pop_function) int32_t js_pop_function(void);
/*
** Encodes the top string (as UTF-8) or buffer and returns its length in bytes, or -1 for other values, or -2 when
** JavaScript threw (the buffer is detached), leaving what it threw instead
*/
IMPORT(stash) int32_t js_stash(void);
/* Copies the stashed bytes to dest and pops the value they came from */
IMPORT(take_stash) void js_take_stash(char *dest);
/* Pops the top string into the scratch buffer as UTF-8 and returns its length, or -1 (popping nothing) if it's too long */
IMPORT(pop_string) int32_t js_pop_string(void);
/* Pushes the property key the host cached as id */
IMPORT(push_key) void js_push_key(int32_t id);
/* Caches the top value (a string) as a property key and returns its id; reset forgets them all */
IMPORT(cache_key) int32_t js_cache_key(void);
IMPORT(reset_keys) void js_reset_keys(void);
/*
** [value] -> [value] when it isn't an array or plain object, returning -1. Otherwise [array] -> [item n, ..., item 1]
** returning n * 2 + 1, or [object] -> [key 1, value 1, ..., key n, value n] returning n * 2.
*/
IMPORT(open) int32_t js_open(void);

/* These return the result's kind, as top_type() would, or -1 when JavaScript threw, leaving what it threw instead */
/* [object, key] -> [value] */
IMPORT(get) int32_t js_get(void);
/* [function, this, ...args] -> [result] */
IMPORT(call) int32_t js_call(int32_t nargs);

/* These return 0, or 1 when JavaScript threw, with the thrown value left on the stack */
/* [object, key, value] -> [] */
IMPORT(set) int32_t js_set(void);
/* [value, constructor] -> [boolean] */
IMPORT(instance_of) int32_t js_instance_of(void);
/*
** [] -> [the property key (by its cache id) of a host value (by its ref)]; returns its kind, or -1 when it threw, or
** JS_SAME, pushing nothing, when it is the value of the ref last (0 for none)
*/
IMPORT(get_ref_key) int32_t js_get_ref_key(int32_t ref, int32_t key, int32_t last);
/* [args...] -> [result]: refs[fn].apply(refs[self] or undefined for -1, args); returns its kind, or -1 when it threw */
IMPORT(call_ref) int32_t js_call_ref(int32_t fn, int32_t self, int32_t nargs);
/* [args...] -> [result]: new refs[ctor](...args); returns its kind, or -1 when it threw */
IMPORT(construct_ref) int32_t js_construct_ref(int32_t ctor, int32_t nargs);
/*
** Encodes refs[ref], an array or when deep a plain object, into the scratch buffer if it fits, else to take; returns
** its length, -1 when it can't, or -2 when it is nested too deeply
*/
IMPORT(encode_ref) int32_t js_encode_ref(int32_t ref, int32_t deep);
IMPORT(take_encoded) void js_take_encoded(char *dest);
/* [] -> [a value encoded by encode()] */
IMPORT(push_encoded) void js_push_encoded(const char *data, int32_t length);
/* [] -> [element i of a host array, 1-based, or property i of another value]; returns its kind, or -1 when it threw */
IMPORT(get_ref_index) int32_t js_get_ref_index(int32_t ref, double index);
/* [value] -> [string] */
IMPORT(to_string) int32_t js_to_string(void);
/* [object] -> [key1, value1, key2, value2, ...]; returns the number of pairs, or -1 when it threw */
IMPORT(entries) int32_t js_entries(void);

/* [value] -> []; returns the typeof index: undefined, null, boolean, number, string, object, function, symbol, bigint */
IMPORT(type_of) int32_t js_type_of(void);
/* [value] -> []; returns 1 for an array, 2 for a plain object, 0 otherwise */
IMPORT(classify) int32_t js_classify(void);
/* [a, b] -> []; returns whether a === b */
IMPORT(equals) int32_t js_equals(void);
/* whether two refs hold the same value */
IMPORT(same_ref) int32_t js_same_ref(int32_t a, int32_t b);
/* [function, ...args] -> [promise of the function's result], as Promise.try() runs it */
IMPORT(spawn) void js_spawn(int32_t nargs);
/* Forgets the host values of JsRefs Lua collected */
IMPORT(release) void js_release(const int32_t *ids, int32_t count);

#define JSREF "JsValue"
#define MAX_DEPTH 100

typedef struct {
	int32_t id;
	/* whether user value BOUND holds the object this function was read from, to call it as a method */
	int32_t bound;
	/* whether user value METHOD holds the last function read from this object */
	int32_t method;
} JsRef;

#define BOUND 1
#define METHOD 2

static lua_State *mainL;
/* Yielded ahead of a promise to have the host wait on it: its address is the marker */
static char AWAIT;

/* the metatable marking a table that goes to JavaScript as an array, which arrays from JavaScript keep */
static char ARRAY_KEY;
/* JsRef's metatable, compared by address, which is quicker than luaL_testudata's lookup by name */
static Table *jsrefmeta;

/* Ids of collected JsRefs, released to the host in batches rather than one call each */
#define RELEASE_BATCH 256
static int32_t released[RELEASE_BATCH];
static int32_t releasedcount;

static JsRef *testref(lua_State *L, int idx) {
	void *p = lua_touserdata(L, idx);
	if (p == NULL || !lua_getmetatable(L, idx)) {
		return NULL;
	}
	const void *meta = lua_topointer(L, -1);
	lua_pop(L, 1);
	return meta == jsrefmeta ? p : NULL;
}

/* Where the host writes short strings for Lua, saving an allocation for each */
#define SCRATCH_SIZE 1024
/* An argument the host hands a thread in the scratch buffer: its kind, then from 8 bytes in a number or short string */
#define ARG_SLOT 40
static char scratch[SCRATCH_SIZE];

/* Property keys the host already holds as strings, by Lua string, so reading obj.name needn't decode name again */
#define KEY_CACHE_MAX 1024
static char KEY_CACHE;
static int cachedkeys;

static const char *const TYPE_NAMES[] = {"undefined", "null", "boolean", "number", "string", "object", "function", "symbol", "bigint"};

/* ---------------------------------------------------------------- Lua -> JS */

static void tojs(lua_State *L, int idx, int depth);

/*
** Tables cross to the host encoded, in one call rather than one for each key and value: a tag byte per value, then
** a double, a u32 length and bytes, a u32 count of values or key-value pairs, or an i32 ref. The buffer is static,
** so a table converted while another is (by a __tojs function) goes after it, and is dropped when it has crossed.
*/
enum {
	TAG_UNDEFINED,
	TAG_FALSE,
	TAG_TRUE,
	TAG_NUMBER,
	TAG_STRING,
	TAG_ARRAY,
	TAG_OBJECT,
	TAG_REF,
	TAG_FUNCTION,
};

static struct {
	char *data;
	size_t len;
	size_t cap;
} enc;

static char *enc_reserve(lua_State *L, size_t n) {
	if (enc.cap - enc.len < n) {
		size_t cap = enc.cap ? enc.cap : 1024;
		while (cap - enc.len < n) {
			cap *= 2;
		}
		char *data = realloc(enc.data, cap);
		if (data == NULL) {
			luaL_error(L, "not enough memory to pass a table to JavaScript");
		}
		enc.data = data;
		enc.cap = cap;
	}
	char *p = enc.data + enc.len;
	enc.len += n;
	return p;
}

/* The registry references of functions encoded so far, which are the host's once they cross, and released if they don't */
static struct {
	int *refs;
	size_t len;
	size_t cap;
} functions;

static void dropfunctions(size_t len) {
	while (functions.len > len) {
		luaL_unref(mainL, LUA_REGISTRYINDEX, functions.refs[--functions.len]);
	}
}

/* A registry reference to the function at idx */
static int reffunction(lua_State *L, int idx) {
	if (functions.len == functions.cap) {
		size_t cap = functions.cap ? functions.cap * 2 : 16;
		int *refs = realloc(functions.refs, cap * sizeof(int));
		if (refs == NULL) {
			luaL_error(L, "not enough memory to pass a function to JavaScript");
		}
		functions.refs = refs;
		functions.cap = cap;
	}
	lua_pushvalue(L, idx);
	int ref = luaL_ref(L, LUA_REGISTRYINDEX);
	functions.refs[functions.len++] = ref;
	return ref;
}

static void enc_tag(lua_State *L, int tag) {
	*enc_reserve(L, 1) = (char)tag;
}

static void enc_u32(lua_State *L, int tag, uint32_t n) {
	char *p = enc_reserve(L, 5);
	p[0] = (char)tag;
	memcpy(p + 1, &n, 4);
}

/*
** How far a conversion has got. Lua code that runs partway through one (__tojs, __gc, __close) restores it, as a
** conversion that failed inside that code, and was caught, leaves behind what it had converted.
*/
typedef struct wl_Mark {
	size_t encoded;
	size_t functions;
	int height;
} wl_Mark;

wl_Mark wl_mark(void) {
	return (wl_Mark){enc.len, functions.len, js_height()};
}

void wl_restore(wl_Mark mark) {
	enc.len = mark.encoded;
	dropfunctions(mark.functions);
	js_truncate(mark.height);
}

/* Calls a __tojs metamethod on the stack with the value at idx, leaving what it returns in its place */
static void calltojs(lua_State *L, int idx) {
	lua_pushvalue(L, idx);
	wl_Mark mark = wl_mark();
	lua_call(L, 1, 1);
	wl_restore(mark);
}

static void encode(lua_State *L, int idx, int depth);

static void encode_tojs(lua_State *L, int idx, int depth) {
	calltojs(L, idx);
	encode(L, -1, depth + 1);
	lua_pop(L, 1);
}

static void encode_table(lua_State *L, int idx, int depth) {
	if (depth > MAX_DEPTH) {
		luaL_error(L, "table nested too deeply (or recursive) to pass to JavaScript");
	}
	/* each level of nesting holds a key, a value and a metafield on the stack */
	luaL_checkstack(L, 4, "table nested too deeply to pass to JavaScript");
	if (luaL_getmetafield(L, idx, "__tojs") != LUA_TNIL) {
		encode_tojs(L, idx, depth);
		return;
	}
	int forcearray = luaL_getmetafield(L, idx, "__jsarray") != LUA_TNIL;
	if (forcearray) {
		lua_pop(L, 1);
	}

	/* a sequence 1..n becomes an array, as does a marked table with integer keys and a few holes; the rest objects */
	lua_Unsigned count = 0;
	lua_Unsigned n = 0;
	int integers = 1;
	lua_pushnil(L);
	while (lua_next(L, idx)) {
		count++;
		if (integers) {
			int isint;
			lua_Integer key = lua_tointegerx(L, -2, &isint);
			integers = lua_type(L, -2) == LUA_TNUMBER && isint && key >= 1;
			if (integers && (lua_Unsigned)key > n) {
				n = (lua_Unsigned)key;
			}
		}
		lua_pop(L, 1);
	}

	if (integers && (forcearray ? n <= 2 * count + 16 : count > 0 && n == count)) {
		enc_u32(L, TAG_ARRAY, (uint32_t)n);
		for (lua_Unsigned i = 1; i <= n; i++) {
			lua_rawgeti(L, idx, (lua_Integer)i);
			encode(L, -1, depth + 1);
			lua_pop(L, 1);
		}
		return;
	}

	/* counted again, as a __tojs or __gc metamethod can change the table */
	size_t counted = enc.len + 1;
	uint32_t pairs = 0;
	enc_u32(L, TAG_OBJECT, 0);
	lua_pushnil(L);
	while (lua_next(L, idx)) {
		int keytype = lua_type(L, -2);
		if (keytype != LUA_TSTRING && keytype != LUA_TNUMBER) {
			luaL_error(L, "cannot use a %s as a JavaScript object key", lua_typename(L, keytype));
		}
		/* encode reads numbers with lua_tonumber, so lua_next's key isn't converted in place */
		encode(L, -2, depth + 1);
		encode(L, -1, depth + 1);
		lua_pop(L, 1);
		pairs++;
	}
	memcpy(enc.data + counted, &pairs, 4);
}

static void encode(lua_State *L, int idx, int depth) {
	idx = lua_absindex(L, idx);
	switch (lua_type(L, idx)) {
		case LUA_TNONE:
		case LUA_TNIL:
			enc_tag(L, TAG_UNDEFINED);
			return;
		case LUA_TBOOLEAN:
			enc_tag(L, lua_toboolean(L, idx) ? TAG_TRUE : TAG_FALSE);
			return;
		case LUA_TNUMBER: {
			double n = (double)lua_tonumber(L, idx);
			char *p = enc_reserve(L, 9);
			p[0] = TAG_NUMBER;
			memcpy(p + 1, &n, 8);
			return;
		}
		case LUA_TSTRING: {
			size_t len;
			const char *s = lua_tolstring(L, idx, &len);
			enc_u32(L, TAG_STRING, (uint32_t)len);
			memcpy(enc_reserve(L, len), s, len);
			return;
		}
		case LUA_TFUNCTION:
			enc_u32(L, TAG_FUNCTION, (uint32_t)reffunction(L, idx));
			return;
		case LUA_TUSERDATA: {
			JsRef *ref = testref(L, idx);
			if (ref) {
				enc_u32(L, TAG_REF, (uint32_t)ref->id);
				return;
			}
			if (luaL_getmetafield(L, idx, "__tojs") != LUA_TNIL) {
				encode_tojs(L, idx, depth);
				return;
			}
			break;
		}
		case LUA_TTABLE:
			encode_table(L, idx, depth);
			return;
		default:
			break;
	}
	luaL_error(L, "cannot pass a %s value to JavaScript", luaL_typename(L, idx));
}

static void tojs(lua_State *L, int idx, int depth) {
	idx = lua_absindex(L, idx);
	switch (lua_type(L, idx)) {
		case LUA_TNONE:
		case LUA_TNIL:
			js_push_undefined();
			return;
		case LUA_TBOOLEAN:
			js_push_boolean(lua_toboolean(L, idx));
			return;
		case LUA_TNUMBER:
			js_push_number(lua_tonumber(L, idx));
			return;
		case LUA_TSTRING: {
			size_t len;
			const char *s = lua_tolstring(L, idx, &len);
			js_push_string(s, len);
			return;
		}
		case LUA_TFUNCTION:
			lua_pushvalue(L, idx);
			js_push_function(luaL_ref(L, LUA_REGISTRYINDEX));
			return;
		case LUA_TUSERDATA: {
			JsRef *ref = testref(L, idx);
			if (ref) {
				js_push_ref(ref->id);
				return;
			}
			if (luaL_getmetafield(L, idx, "__tojs") != LUA_TNIL) {
				calltojs(L, idx);
				tojs(L, -1, depth + 1);
				lua_pop(L, 1);
				return;
			}
			break;
		}
		case LUA_TTABLE: {
			size_t start = enc.len;
			size_t before = functions.len;
			encode_table(L, idx, depth);
			js_push_encoded(enc.data + start, (int32_t)(enc.len - start));
			enc.len = start;
			functions.len = before;
			return;
		}
		default:
			break;
	}
	luaL_error(L, "cannot pass a %s value to JavaScript", luaL_typename(L, idx));
}

/* ---------------------------------------------------------------- JS -> Lua */

/* what a JavaScript object that Lua holds counts for in when to collect garbage, as its own size isn't known here */
#define HOST_COST 8192

/* Not inlined, as it has many callers and would add kilobytes */
__attribute__((noinline)) static void newref(lua_State *L, int32_t id) {
	JsRef *ref = lua_newuserdatauv(L, sizeof(JsRef), 2);
	luaE_setdebt(G(L), G(L)->GCdebt - HOST_COST);
	ref->id = id;
	ref->bound = 0;
	ref->method = 0;
	/* as lua_setmetatable would, without finding the metatable in the registry, which keeps it, for every value */
	Udata *u = uvalue(s2v(L->top.p - 1));
	u->metatable = jsrefmeta;
	luaC_objbarrier(L, u, jsrefmeta);
	luaC_checkfinalizer(L, obj2gco(u), jsrefmeta);
}

static void pushnumber(lua_State *L, double n) {
	/* whole numbers JavaScript holds exactly become Lua integers, as Lua code expects of counts and indexes */
	if (n >= -9007199254740992.0 && n <= 9007199254740992.0 && n == floor(n) && !(n == 0 && signbit(n))) {
		lua_pushinteger(L, (lua_Integer)n);
	} else {
		lua_pushnumber(L, n);
	}
}

/* Pushes a host value of the given kind as a Lua value, popping it from the host stack unless it came inline in data */
static void fromjsat(lua_State *L, int type, const char *data) {
	if (type & JS_INLINE) {
		switch (type & JS_KIND) {
			case JS_NIL:
				lua_pushnil(L);
				return;
			case JS_BOOLEAN:
				lua_pushboolean(L, type >> 8);
				return;
			case JS_NUMBER: {
				double n;
				memcpy(&n, data, sizeof n);
				pushnumber(L, n);
				return;
			}
			case JS_STRING:
				lua_pushlstring(L, data, (size_t)(type >> 8));
				return;
			case JS_LUA_FUNCTION:
				lua_rawgeti(L, LUA_REGISTRYINDEX, type >> 8);
				return;
			default:
				newref(L, type >> 8);
				return;
		}
	}
	switch (type) {
		case JS_NIL:
			js_pop();
			lua_pushnil(L);
			return;
		case JS_BOOLEAN:
			lua_pushboolean(L, js_pop_boolean());
			return;
		case JS_NUMBER:
			pushnumber(L, js_pop_number());
			return;
		case JS_STRING: {
			int32_t len = js_pop_string();
			if (len >= 0) {
				lua_pushlstring(L, scratch, (size_t)len);
				return;
			}
			len = js_stash();
			luaL_Buffer b;
			char *dest = luaL_buffinitsize(L, &b, (size_t)len);
			js_take_stash(dest);
			luaL_pushresultsize(&b, (size_t)len);
			return;
		}
		case JS_LUA_FUNCTION:
			lua_rawgeti(L, LUA_REGISTRYINDEX, js_pop_function());
			return;
		default:
			newref(L, js_pop_ref());
			return;
	}
}

static void fromjsas(lua_State *L, int type) {
	fromjsat(L, type, scratch);
}

/* Pops the top host value and pushes it as a Lua value */
static void fromjs(lua_State *L) {
	fromjsas(L, js_top_type());
}

/* Raises the value JavaScript threw as a Lua error */
static int throwjs(lua_State *L) {
	fromjs(L);
	return lua_error(L);
}

/* Pops a call's result, of the given kind, and returns it with whether it is a promise to wait on */
static int callresult(lua_State *L, int type) {
	if (type < 0) {
		return throwjs(L);
	}
	fromjsas(L, type);
	lua_pushboolean(L, (type & JS_KIND) == JS_THENABLE);
	return 2;
}

static JsRef *checkref(lua_State *L, int idx) {
	JsRef *ref = testref(L, idx);
	if (ref == NULL) {
		luaL_typeerror(L, idx, JSREF);
	}
	return ref;
}

/* ---------------------------------------------------------------- js.core */

static int core_global(lua_State *L) {
	js_push_global();
	newref(L, js_pop_ref());
	return 1;
}

/* packed, since one word to a line would take 24 lines */
/* clang-format off */
static const char *const KEYWORDS[] = {
	"and", "break", "do", "else", "elseif", "end", "false", "for", "function", "global", "goto", "if", "in",
	"local", "nil", "not", "or", "repeat", "return", "then", "true", "until", "while", NULL,
};
/* clang-format on */

/* Whether key is a Lua keyword with an underscore appended, such as do_ for step.do */
static int iskeywordalias(const char *key, size_t len) {
	if (len < 3 || key[len - 1] != '_') {
		return 0;
	}
	for (const char *const *keyword = KEYWORDS; *keyword; keyword++) {
		if (strlen(*keyword) == len - 1 && memcmp(*keyword, key, len - 1) == 0) {
			return 1;
		}
	}
	return 0;
}

/*
** The host's id for a string property key, caching it on first use. Lua can't write step:do() or p:then(), so do_
** names do (no fallback: RPC stubs have every name).
*/
static int32_t keyid(lua_State *L, int idx) {
	idx = lua_absindex(L, idx);
	lua_rawgetp(L, LUA_REGISTRYINDEX, &KEY_CACHE);
	lua_pushvalue(L, idx);
	if (lua_rawget(L, -2) == LUA_TNUMBER) {
		int32_t id = (int32_t)lua_tointeger(L, -1);
		lua_pop(L, 2);
		return id;
	}
	lua_pop(L, 1);
	size_t len;
	const char *key = lua_tolstring(L, idx, &len);
	js_push_string(key, iskeywordalias(key, len) ? len - 1 : len);
	/* the cache is for the few names code uses again and again, so it starts over rather than growing without end */
	if (cachedkeys >= KEY_CACHE_MAX) {
		js_reset_keys();
		lua_pop(L, 1);
		lua_newtable(L);
		lua_pushvalue(L, -1);
		lua_rawsetp(L, LUA_REGISTRYINDEX, &KEY_CACHE);
		cachedkeys = 0;
	}
	lua_pushvalue(L, idx);
	int32_t id = js_cache_key();
	lua_pushinteger(L, id);
	lua_rawset(L, -3);
	cachedkeys++;
	lua_pop(L, 1);
	js_pop();
	return id;
}

static void pushkey(lua_State *L, int idx) {
	if (lua_type(L, idx) != LUA_TSTRING) {
		tojs(L, idx, 0);
		return;
	}
	js_push_key(keyid(L, idx));
}

static int core_get(lua_State *L) {
	JsRef *self = checkref(L, 1);
	luaL_checkany(L, 2);
	int type;
	lua_Integer index;
	if (lua_type(L, 2) == LUA_TSTRING) {
		/* one call for the usual obj.name, rather than pushing the object and the key first */
		int32_t key = keyid(L, 2);
		int32_t last = 0;
		if (self->method) {
			/* on the stack, since a getter can call Lua code that reads another method from this object */
			lua_getiuservalue(L, 1, METHOD);
			last = ((JsRef *)lua_touserdata(L, -1))->id;
		}
		type = js_get_ref_key(self->id, key, last);
		if (type == JS_SAME) {
			return 1;
		}
	} else if (lua_isinteger(L, 2) && (index = lua_tointeger(L, 2)) >= INT32_MIN && index <= INT32_MAX) {
		type = js_get_ref_index(self->id, (double)index);
	} else {
		tojs(L, 1, 0);
		pushkey(L, 2);
		type = js_get();
	}
	if (type < 0) {
		return throwjs(L);
	}
	fromjsas(L, type);
	/* RPC methods (stub.method) are thenable functions */
	int kind = type & JS_KIND;
	if (kind == JS_FUNCTION || kind == JS_THENABLE) {
		/* remember the object, so obj:method() and obj.method() both call it with this = obj */
		JsRef *ref = lua_touserdata(L, -1);
		ref->bound = 1;
		lua_pushvalue(L, 1);
		lua_setiuservalue(L, -2, BOUND);
		/* kept for the next read, as loops call one method again and again; it goes when the object does */
		lua_pushvalue(L, -1);
		lua_setiuservalue(L, 1, METHOD);
		self->method = 1;
	}
	return 1;
}

static int core_set(lua_State *L) {
	checkref(L, 1);
	luaL_checkany(L, 2);
	tojs(L, 1, 0);
	pushkey(L, 2);
	tojs(L, 3, 0);
	if (js_set()) {
		return throwjs(L);
	}
	return 0;
}

/* Calls the JsRef at 1 with the arguments after it and this = the object it was read from, if any, as js_call_ref() */
static int callref(lua_State *L) {
	JsRef *ref = checkref(L, 1);
	int top = lua_gettop(L);
	int first = 2;
	int32_t self = -1;
	if (ref->bound) {
		lua_getiuservalue(L, 1, BOUND);
		self = ((JsRef *)lua_touserdata(L, -1))->id;
		/* obj:method(...) passes obj again as the first argument, perhaps read again: another JsRef for it */
		if (top >= 2 && lua_rawequal(L, -1, 2)) {
			first = 3;
		} else if (top >= 2) {
			JsRef *arg = testref(L, 2);
			if (arg && js_same_ref(arg->id, self)) {
				first = 3;
			}
		}
		lua_pop(L, 1);
	}
	for (int i = first; i <= top; i++) {
		tojs(L, i, 0);
	}
	return js_call_ref(ref->id, self, top - first + 1);
}

/* core.call(f, ...): the result of f(...), and whether it's a promise to wait on */
static int core_call(lua_State *L) {
	return callresult(L, callref(L));
}

/* Finishes a call that waited, resumed with whether its promise resolved and what with */
static int settled(lua_State *L, int status, lua_KContext ctx) {
	(void)status;
	(void)ctx;
	if (!lua_toboolean(L, -2)) {
		return lua_error(L);
	}
	return 1;
}

/* core.invoke(f, ...), JsValue's __call: the result of f(...), waited on when it's a promise, as js.lua's await waits */
static int core_invoke(lua_State *L) {
	int type = callref(L);
	if (type < 0) {
		return throwjs(L);
	}
	fromjsas(L, type);
	if ((type & JS_KIND) != JS_THENABLE) {
		return 1;
	}
	if (!lua_isyieldable(L)) {
		return luaL_error(
			L, "cannot wait for a JavaScript promise here: Lua cannot yield across C functions such as table.sort or string.gsub callbacks");
	}
	/* only the promise is left on the stack, so the wait doesn't keep the arguments */
	lua_replace(L, 1);
	lua_settop(L, 1);
	lua_pushlightuserdata(L, &AWAIT);
	lua_insert(L, 1);
	/* owned: only this call has seen the promise (see wl_thread_resume) */
	lua_pushboolean(L, 1);
	return lua_yieldk(L, 3, 0, settled);
}

/* core.apply(f, this, ...): calls f with an explicit this */
static int core_apply(lua_State *L) {
	checkref(L, 1);
	int top = lua_gettop(L);
	for (int i = 1; i <= top; i++) {
		tojs(L, i, 0);
	}
	if (top < 2) {
		js_push_undefined();
	}
	return callresult(L, js_call(top > 2 ? top - 2 : 0));
}

static int core_new(lua_State *L) {
	JsRef *ctor = checkref(L, 1);
	int top = lua_gettop(L);
	for (int i = 2; i <= top; i++) {
		tojs(L, i, 0);
	}
	return callresult(L, js_construct_ref(ctor->id, top - 1));
}

static int core_typeof(lua_State *L) {
	luaL_checkany(L, 1);
	tojs(L, 1, 0);
	lua_pushstring(L, TYPE_NAMES[js_type_of()]);
	return 1;
}

static int core_classify(lua_State *L) {
	if (!testref(L, 1)) {
		lua_pushnil(L);
		return 1;
	}
	tojs(L, 1, 0);
	switch (js_classify()) {
		case 1:
			lua_pushliteral(L, "array");
			break;
		case 2:
			lua_pushliteral(L, "object");
			break;
		default:
			lua_pushnil(L);
	}
	return 1;
}

static int core_instanceof(lua_State *L) {
	luaL_checkany(L, 1);
	checkref(L, 2);
	tojs(L, 1, 0);
	tojs(L, 2, 0);
	if (js_instance_of()) {
		return throwjs(L);
	}
	fromjs(L);
	return 1;
}

static int core_equals(lua_State *L) {
	tojs(L, 1, 0);
	tojs(L, 2, 0);
	lua_pushboolean(L, js_equals());
	return 1;
}

static int core_tostring(lua_State *L) {
	luaL_checkany(L, 1);
	tojs(L, 1, 0);
	if (js_to_string()) {
		return throwjs(L);
	}
	fromjs(L);
	return 1;
}

static int core_isref(lua_State *L) {
	lua_pushboolean(L, testref(L, 1) != NULL);
	return 1;
}

static int core_isthenable(lua_State *L) {
	if (!testref(L, 1)) {
		lua_pushboolean(L, 0);
		return 1;
	}
	tojs(L, 1, 0);
	lua_pushboolean(L, js_top_type() == JS_THENABLE);
	js_pop();
	return 1;
}

/* core.entries(obj): a flat table of key, value pairs, for __pairs */
static int core_entries(lua_State *L) {
	checkref(L, 1);
	tojs(L, 1, 0);
	int32_t count = js_entries();
	if (count < 0) {
		return throwjs(L);
	}
	lua_createtable(L, count * 2, 0);
	for (int32_t i = count * 2; i >= 1; i--) {
		fromjs(L);
		lua_rawseti(L, -2, i);
	}
	return 1;
}

/* core.tojs(value): the value converted to JavaScript, as a JsValue */
static int core_tojs(lua_State *L) {
	luaL_checkany(L, 1);
	tojs(L, 1, 0);
	newref(L, js_pop_ref());
	return 1;
}

/* Pops the host's top value as Lua tables, deeply, when it's an array or plain object */
static void tolua(lua_State *L, int depth) {
	if (depth > MAX_DEPTH) {
		luaL_error(L, "value nested too deeply (or recursive) to convert to Lua");
	}
	luaL_checkstack(L, 3, "value nested too deeply to convert to Lua");
	int type = js_top_type();
	int32_t shape = type == JS_OBJECT ? js_open() : -1;
	if (shape < 0) {
		fromjs(L);
		return;
	}
	int32_t n = shape >> 1;
	if (shape & 1) {
		lua_createtable(L, n, 0);
		for (int32_t i = 1; i <= n; i++) {
			tolua(L, depth + 1);
			lua_rawseti(L, -2, i);
		}
		lua_rawgetp(L, LUA_REGISTRYINDEX, &ARRAY_KEY);
		lua_setmetatable(L, -2);
		return;
	}
	lua_createtable(L, 0, n);
	for (int32_t i = 0; i < n; i++) {
		tolua(L, depth + 1);
		fromjs(L);
		lua_insert(L, -2);
		lua_rawset(L, -3);
	}
}

/* Pushes a value the host encoded (the reverse of encode()), returning where its encoding ends */
static const char *decode(lua_State *L, const char *p) {
	uint32_t n;
	switch (*p++) {
		case TAG_UNDEFINED:
			lua_pushnil(L);
			return p;
		case TAG_FALSE:
		case TAG_TRUE:
			lua_pushboolean(L, p[-1] == TAG_TRUE);
			return p;
		case TAG_NUMBER: {
			double d;
			memcpy(&d, p, 8);
			pushnumber(L, d);
			return p + 8;
		}
		default:
			break;
	}
	memcpy(&n, p, 4);
	p += 4;
	switch (p[-5]) {
		case TAG_STRING:
			lua_pushlstring(L, p, n);
			return p + n;
		case TAG_ARRAY:
			luaL_checkstack(L, 3, "value nested too deeply to convert to Lua");
			lua_createtable(L, (int)n, 0);
			for (uint32_t i = 1; i <= n; i++) {
				p = decode(L, p);
				lua_rawseti(L, -2, i);
			}
			lua_rawgetp(L, LUA_REGISTRYINDEX, &ARRAY_KEY);
			lua_setmetatable(L, -2);
			return p;
		case TAG_OBJECT:
			luaL_checkstack(L, 3, "value nested too deeply to convert to Lua");
			lua_createtable(L, 0, (int)n);
			for (uint32_t i = 0; i < n; i++) {
				p = decode(L, p);
				p = decode(L, p);
				lua_rawset(L, -3);
			}
			return p;
		case TAG_REF:
			newref(L, (int32_t)n);
			return p;
		default:
			lua_rawgeti(L, LUA_REGISTRYINDEX, (lua_Integer)n);
			return p;
	}
}

/* An encoded array's length, for count when there is one */
static void arraycount(const char *data, uint32_t *count) {
	if (count && data[0] == TAG_ARRAY) {
		memcpy(count, data + 1, 4);
	}
}

/* Pushes refs[ref] converted to a table, deeply or only its elements, as decode() reads it; returns 0 if it can't. count gets an array's length */
static int pushencoded(lua_State *L, int32_t ref, int deep, uint32_t *count) {
	int32_t len = js_encode_ref(ref, deep);
	if (len == -2) {
		luaL_error(L, "value nested too deeply (or recursive) to convert to Lua");
	}
	if (len == -3) {
		throwjs(L);
	}
	if (len < 0) {
		return 0;
	}
	/* a copy, which collecting garbage while decoding (running __gc metamethods that use the bridge) can't overwrite */
	if (len <= SCRATCH_SIZE) {
		char data[SCRATCH_SIZE];
		memcpy(data, scratch, (size_t)len);
		arraycount(data, count);
		decode(L, data);
		return 1;
	}
	char *data = lua_newuserdatauv(L, (size_t)len, 0);
	js_take_encoded(data);
	arraycount(data, count);
	decode(L, data);
	lua_remove(L, -2);
	return 1;
}

/* core.tolua(value): JavaScript arrays and plain objects converted to Lua tables, deeply; other values as they are */
static int core_tolua(lua_State *L) {
	luaL_checkany(L, 1);
	JsRef *ref = testref(L, 1);
	if (!ref) {
		lua_settop(L, 1);
		return 1;
	}
	if (pushencoded(L, ref->id, 1, NULL)) {
		return 1;
	}
	tojs(L, 1, 0);
	tolua(L, 0);
	return 1;
}

/* core.elements(value): a table of a JavaScript array's elements, as they are, or nil for any other value */
static int core_elements(lua_State *L) {
	JsRef *ref = testref(L, 1);
	uint32_t count = 0;
	if (!ref || !pushencoded(L, ref->id, 0, &count)) {
		lua_pushnil(L);
		return 1;
	}
	/* null or undefined elements are holes, which end ipairs over a table, so the length goes too when there are any */
	for (uint32_t i = 1; i <= count; i++) {
		int type = lua_rawgeti(L, -1, (lua_Integer)i);
		lua_pop(L, 1);
		if (type == LUA_TNIL) {
			lua_pushinteger(L, (lua_Integer)count);
			return 2;
		}
	}
	return 1;
}

/* core.len(value): value.length, for the # operator */
static int core_len(lua_State *L) {
	JsRef *self = checkref(L, 1);
	lua_pushliteral(L, "length");
	int type = js_get_ref_key(self->id, keyid(L, -1), 0);
	lua_pop(L, 1);
	if (type < 0) {
		return throwjs(L);
	}
	fromjsas(L, type);
	return 1;
}

/* core.tobytes(s): a Uint8Array of a Lua string's bytes, for binary data UTF-8 decoding would mangle */
static int core_tobytes(lua_State *L) {
	size_t len;
	const char *s = luaL_checklstring(L, 1, &len);
	js_push_bytes(s, len);
	newref(L, js_pop_ref());
	return 1;
}

/* core.frombytes(buffer): a Lua string of an ArrayBuffer's or typed array's bytes */
static int core_frombytes(lua_State *L) {
	luaL_checkany(L, 1);
	tojs(L, 1, 0);
	int32_t len = js_stash();
	if (len == -2) {
		return throwjs(L);
	}
	if (len < 0) {
		js_pop();
		return luaL_typeerror(L, 1, "ArrayBuffer, typed array or string");
	}
	luaL_Buffer b;
	char *dest = luaL_buffinitsize(L, &b, (size_t)len);
	js_take_stash(dest);
	luaL_pushresultsize(&b, (size_t)len);
	return 1;
}

/* core.spawn(f, ...): a promise of f(...), which runs until it first waits */
static int core_spawn(lua_State *L) {
	luaL_checkany(L, 1);
	int top = lua_gettop(L);
	for (int i = 1; i <= top; i++) {
		tojs(L, i, 0);
	}
	js_spawn(top - 1);
	newref(L, js_pop_ref());
	return 1;
}

static void flushreleased(void) {
	if (releasedcount > 0) {
		js_release(released, releasedcount);
		releasedcount = 0;
	}
}

/* Lets go of the host's object, leaving a reference that reads as undefined; id 0 is one already let go */
static void releaseref(JsRef *ref) {
	if (ref->id == 0) {
		return;
	}
	released[releasedcount++] = ref->id;
	ref->id = 0;
	if (releasedcount == RELEASE_BATCH) {
		flushreleased();
	}
}

/* For the collector (the patch to lgc.c): releases a JsRef, or returns 0 for another userdata, whose __gc is to run */
int wl_collectref(const Udata *u) {
	if (jsrefmeta == NULL || u->metatable != jsrefmeta) {
		return 0;
	}
	releaseref((JsRef *)getudatamem(u));
	return 1;
}

static int core_gc(lua_State *L) {
	releaseref(lua_touserdata(L, 1));
	return 0;
}

static const luaL_Reg core_functions[] = {
	{"global", core_global},
	{"get", core_get},
	{"set", core_set},
	{"call", core_call},
	{"invoke", core_invoke},
	{"apply", core_apply},
	{"new", core_new},
	{"typeof", core_typeof},
	{"classify", core_classify},
	{"instanceof", core_instanceof},
	{"equals", core_equals},
	{"tostring", core_tostring},
	{"isref", core_isref},
	{"isthenable", core_isthenable},
	{"entries", core_entries},
	{"elements", core_elements},
	{"tojs", core_tojs},
	{"tolua", core_tolua},
	{"len", core_len},
	{"tobytes", core_tobytes},
	{"frombytes", core_frombytes},
	{"spawn", core_spawn},
	{NULL, NULL},
};

static int luaopen_core(lua_State *L) {
	luaL_newlib(L, core_functions);

	/* lua/js.lua sets the other metamethods */
	luaL_newmetatable(L, JSREF);
	lua_pushcfunction(L, core_gc);
	lua_setfield(L, -2, "__gc");
	jsrefmeta = hvalue(s2v(L->top.p - 1));
	lua_setfield(L, -2, "metatable");

	lua_pushlightuserdata(L, &AWAIT);
	lua_setfield(L, -2, "AWAIT");

	lua_createtable(L, 0, 1);
	lua_pushboolean(L, 1);
	lua_setfield(L, -2, "__jsarray");
	lua_pushvalue(L, -1);
	lua_rawsetp(L, LUA_REGISTRYINDEX, &ARRAY_KEY);
	lua_setfield(L, -2, "arraymeta");

	js_push_null();
	newref(L, js_pop_ref());
	lua_setfield(L, -2, "null");
	return 1;
}

/* ---------------------------------------------------------------- threads */

/* Hands its arguments, a finished thread's results, to the host */
static int pushresults(lua_State *L) {
	int n = lua_gettop(L);
	for (int i = 1; i <= n; i++) {
		tojs(L, i, 0);
	}
	lua_pushinteger(L, n);
	return 1;
}

/* Whether handing the value at idx to the host can't fail, so needs no protection */
static int simple(lua_State *L, int idx) {
	switch (lua_type(L, idx)) {
		case LUA_TNIL:
		case LUA_TBOOLEAN:
		case LUA_TNUMBER:
		case LUA_TSTRING:
			return 1;
		case LUA_TUSERDATA:
			return testref(L, idx) != NULL;
		default:
			return 0;
	}
}

static lua_State *getthread(int32_t tid) {
	lua_rawgeti(mainL, LUA_REGISTRYINDEX, tid);
	lua_State *T = lua_tothread(mainL, -1);
	lua_pop(mainL, 1);
	return T;
}

/* As many frames as V8 shows and then some: a deep recursion's frames go on and on */
#define MAXFRAMES 20

/* Whether the table on top holds obj (at objidx) within level levels, leaving its dotted name in place of the table */
static int findfield(lua_State *L, int objidx, int level) {
	if (level == 0 || !lua_istable(L, -1)) {
		return 0;
	}
	lua_pushnil(L);
	while (lua_next(L, -2)) {
		if (lua_type(L, -2) == LUA_TSTRING) {
			if (lua_rawequal(L, objidx, -1)) {
				lua_pop(L, 1);
				return 1;
			}
			if (findfield(L, objidx, level - 1)) {
				lua_pushliteral(L, ".");
				lua_replace(L, -3);
				lua_concat(L, 3);
				return 1;
			}
		}
		lua_pop(L, 1);
	}
	return 0;
}

/*
** Pushes a frame's function name: where a loaded module holds it (worker.json.encode, string.format), as
** luaL_traceback finds it, else the name the calling code used, else nil
*/
static const char *pushframename(lua_State *L, lua_Debug *ar) {
	int top = lua_gettop(L);
	lua_getinfo(L, "f", ar);
	lua_getfield(L, LUA_REGISTRYINDEX, LUA_LOADED_TABLE);
	luaL_checkstack(L, 6, "not enough stack");
	if (findfield(L, top + 1, 2)) {
		const char *name = lua_tostring(L, -1);
		lua_pushstring(L, strncmp(name, LUA_GNAME ".", 3) == 0 ? name + 3 : name);
		lua_replace(L, top + 1);
		lua_settop(L, top + 1);
		return lua_tostring(L, -1);
	}
	lua_settop(L, top);
	if (*ar->namewhat != '\0') {
		return lua_pushstring(L, ar->name);
	}
	lua_pushnil(L);
	return NULL;
}

/*
** Pushes thread T's Lua frames in V8's format, innermost first and each on a line of its own ("\n    at helper
** (src/main.lua:3)"), so JavaScript tools read them as they read their own. C functions are left out: they're mostly
** the bridge, and a frame without a file and line confuses tools that reparse stacks (wrangler).
*/
static int pushframes(lua_State *L) {
	lua_State *T = lua_tothread(L, 1);
	lua_Debug ar;
	int count = 0;
	lua_pushliteral(L, "");
	for (int level = 0; count < MAXFRAMES && lua_getstack(T, level, &ar); level++) {
		lua_getinfo(T, "Sln", &ar);
		if (*ar.what == 'C') {
			continue;
		}
		const char *name = pushframename(L, &ar);
		/* as V8 names a function without one, which tools that reparse stacks (wrangler) expect */
		if (name == NULL) {
			lua_pop(L, 1);
			name = lua_pushliteral(L, "<anonymous>");
		}
		/* a chunk's @name is its file; short_src would cut a long one short */
		const char *source = ar.source[0] == '@' ? ar.source + 1 : ar.short_src;
		if (ar.currentline > 0) {
			lua_pushfstring(L, "\n    at %s (%s:%d)", name, source, ar.currentline);
		} else {
			lua_pushfstring(L, "\n    at %s (%s)", name, source);
		}
		lua_remove(L, -2);
		lua_concat(L, 2);
		count++;
	}
	return 1;
}

/* A failed thread's error (1) as a message, using a __tostring that works */
static int errormessage(lua_State *L) {
	if (luaL_getmetafield(L, 1, "__tostring") != LUA_TNIL) {
		lua_pushvalue(L, 1);
		if (lua_pcall(L, 1, 1, 0) == LUA_OK && lua_type(L, -1) == LUA_TSTRING) {
			return 1;
		}
		lua_settop(L, 1);
	}
	/* a number becomes its string in place, leaving it on top */
	if (lua_tostring(L, 1) == NULL) {
		lua_pushfstring(L, "(error object is a %s value)", luaL_typename(L, 1));
	}
	return 1;
}

/*
** Hands a failed thread's error to the host, above its frames: a JavaScript error as itself, anything else as a
** message. Both are made on the main thread, protected: the failed thread may have no stack left, and they can fail.
*/
static void pusherror(lua_State *T) {
	static const char failed[] = "a Lua error that couldn't be turned into a message";
	lua_xmove(T, mainL, 1);
	lua_pushcfunction(mainL, pushframes);
	lua_pushthread(T);
	lua_xmove(T, mainL, 1);
	if (lua_pcall(mainL, 1, 1, 0) == LUA_OK) {
		tojs(mainL, -1, 0);
	} else {
		js_push_string("", 0);
	}
	lua_pop(mainL, 1);
	JsRef *ref = testref(mainL, -1);
	if (ref) {
		js_push_ref(ref->id);
	} else {
		lua_pushcfunction(mainL, errormessage);
		lua_pushvalue(mainL, -2);
		if (lua_pcall(mainL, 1, 1, 0) == LUA_OK) {
			tojs(mainL, -1, 0);
		} else {
			js_push_string(failed, sizeof failed - 1);
		}
		lua_pop(mainL, 1);
	}
	lua_pop(mainL, 1);
}

/* ---------------------------------------------------------------- exports */

EXPORT(wl_malloc) void *wl_malloc(size_t size) {
	return malloc(size);
}

EXPORT(wl_free) void wl_free(void *ptr) {
	free(ptr);
}

/* luai_makeseed (wasi_config.h): what seeds a new state's string hashes and math.random */
unsigned int wl_makeseed(void) {
	unsigned int seed;
	if (__wasi_random_get((uint8_t *)&seed, sizeof seed) != __WASI_ERRNO_SUCCESS) {
		/* as Lua seeds itself */
		seed = (unsigned int)time(NULL);
	}
	return seed;
}

EXPORT(wl_init) void wl_init(void) {
	mainL = luaL_newstate();
	luaL_openlibs(mainL);
	/* Workers keep modules alive and allocate per-request garbage, which generational GC collects without rescanning them */
	lua_gc(mainL, LUA_GCGEN);
	/* a Worker's heap is small, so collecting each time it grows by half, not by Lua's fifth, costs little memory */
	lua_gc(mainL, LUA_GCPARAM, LUA_GCPMINORMUL, 50);
	lua_newtable(mainL);
	lua_rawsetp(mainL, LUA_REGISTRYINDEX, &KEY_CACHE);
	lua_getfield(mainL, LUA_REGISTRYINDEX, LUA_PRELOAD_TABLE);
	lua_pushcfunction(mainL, luaopen_core);
	lua_setfield(mainL, -2, "js.core");
	lua_pop(mainL, 1);
}

/* The main state, for attaching ahead-of-time kernels (aot.c) */
lua_State *wl_main_state(void) {
	return mainL;
}

EXPORT(wl_scratch) char *wl_scratch(void) {
	return scratch;
}

/* Seeds math.random afresh in a VM restored from a snapshot, whose seed every isolate would otherwise share */
EXPORT(wl_reseed) void wl_reseed(uint32_t n1, uint32_t n2) {
	luaL_getsubtable(mainL, LUA_REGISTRYINDEX, LUA_LOADED_TABLE);
	lua_getfield(mainL, -1, "math");
	lua_getfield(mainL, -1, "randomseed");
	lua_pushinteger(mainL, n1);
	lua_pushinteger(mainL, n2);
	if (lua_pcall(mainL, 2, 0, 0) != LUA_OK) {
		lua_pop(mainL, 1);
	}
	lua_pop(mainL, 2);
}

/*
** Registers a module in package.preload, from source or (binary set) from bytecode the build compiled with this VM;
** returns 0, or 1 with the error message on the host stack
*/
EXPORT(wl_preload) int32_t wl_preload(const char *name, size_t namelen, const char *source, size_t sourcelen, const char *chunkname, int32_t binary) {
	if (luaL_loadbufferx(mainL, source, sourcelen, chunkname, binary ? "b" : "t") != LUA_OK) {
		tojs(mainL, -1, 0);
		lua_pop(mainL, 1);
		return 1;
	}
	lua_getfield(mainL, LUA_REGISTRYINDEX, LUA_PRELOAD_TABLE);
	lua_pushlstring(mainL, name, namelen);
	lua_pushvalue(mainL, -3);
	lua_settable(mainL, -3);
	lua_pop(mainL, 2);
	return 0;
}

/* Pushes a global function to the host */
EXPORT(wl_global) void wl_global(const char *name) {
	lua_getglobal(mainL, name);
	if (lua_isfunction(mainL, -1)) {
		tojs(mainL, -1, 0);
	} else {
		js_push_undefined();
	}
	lua_pop(mainL, 1);
}

/* Threads that finished, kept for the next call rather than made for each */
#define THREAD_POOL 32
static int32_t pool[THREAD_POOL];
static int pooled;

static int32_t resumethread(int32_t tid, int32_t nargs, const char *args);

/* Resumes from the host, which outside any other resume can't be inside a table conversion, even one an error ended */
static int resumes;
#define MAX_NESTING 100

/* The coroutine lua_resume is running (the patch to ldo.c) */
lua_State *wl_running;

/* The thread wl_thread_start last started, for the host to resume once what it waits on settles */
static int32_t started;

/*
** Copies arguments the host left in the scratch buffer (inl set) to args, before anything can collect garbage, whose
** __gc metamethods may use the bridge, overwriting them. Returns NULL when they are all on the host stack instead.
*/
static const char *copyargs(char *args, int32_t nargs, int32_t inl) {
	return inl ? memcpy(args, scratch, (size_t)nargs * ARG_SLOT) : NULL;
}

/*
** Calls the function the registry holds at ref on a new thread, as wl_thread_resume() resumes one: the thread is
** wl_thread_started()'s until the next start.
*/
EXPORT(wl_thread_start) int32_t wl_thread_start(int32_t ref, int32_t nargs, int32_t inl) {
	char buffer[SCRATCH_SIZE];
	const char *args = copyargs(buffer, nargs, inl);
	int32_t tid;
	lua_State *T;
	if (pooled > 0) {
		tid = pool[--pooled];
		T = getthread(tid);
	} else {
		T = lua_newthread(mainL);
		tid = luaL_ref(mainL, LUA_REGISTRYINDEX);
	}
	/* the function is the thread's body, so a yield in its code returns to lua_resume without a C frame to unwind */
	lua_rawgeti(T, LUA_REGISTRYINDEX, ref);
	int32_t result = resumethread(tid, nargs, args);
	/* after it runs, which may start others */
	started = tid;
	return result;
}

EXPORT(wl_thread_started) int32_t wl_thread_started(void) {
	return started;
}

/* A thread that returned can run another function once its stack is empty; one that failed is discarded */
static void endthread(int32_t tid, lua_State *T, int finished) {
	if (finished && pooled < THREAD_POOL) {
		lua_settop(T, 0);
		pool[pooled++] = tid;
		return;
	}
	if (!finished) {
		/* an error leaves the thread's stack as it was, so its <close> variables are still to close */
		wl_Mark mark = wl_mark();
		lua_closethread(T, wl_running);
		wl_restore(mark);
	}
	luaL_unref(mainL, LUA_REGISTRYINDEX, tid);
}

/*
** Resumes a thread with the top nargs host values as arguments. Returns how many results
** it pushed to the host when it finished, -1 with a promise pushed when it waits on one,
** or -2 with the error pushed when it failed. A thread that ends is released.
*/
EXPORT(wl_thread_resume) int32_t wl_thread_resume(int32_t tid, int32_t nargs, int32_t inl) {
	char buffer[SCRATCH_SIZE];
	return resumethread(tid, nargs, copyargs(buffer, nargs, inl));
}

static int32_t threadresume(int32_t tid, int32_t nargs, const char *args);

static int32_t resumethread(int32_t tid, int32_t nargs, const char *args) {
	if (resumes == 0) {
		enc.len = 0;
		dropfunctions(0);
	}
	resumes++;
	int32_t result = threadresume(tid, nargs, args);
	resumes--;
	if (resumes == 0) {
		/* a batch that isn't full would keep the host's objects alive until Lua collects enough more to fill it */
		flushreleased();
	}
	return result;
}

static int32_t threadresume(int32_t tid, int32_t nargs, const char *args) {
	lua_State *T = getthread(tid);
	if (!lua_checkstack(T, nargs + LUA_MINSTACK)) {
		/* errors go above their frames, as pusherror() leaves them */
		js_push_string("", 0);
		js_push_string("too many arguments", 18);
		luaL_unref(mainL, LUA_REGISTRYINDEX, tid);
		return -2;
	}
	int base = lua_gettop(T);
	lua_settop(T, base + nargs);
	if (args) {
		for (int i = 1; i <= nargs; i++) {
			int32_t kind;
			memcpy(&kind, args + (i - 1) * ARG_SLOT, 4);
			if (kind & JS_INLINE) {
				fromjsat(T, kind, args + (i - 1) * ARG_SLOT + 8);
				lua_replace(T, base + i);
			}
		}
		/* the rest are on the host stack, in order */
		for (int i = nargs; i >= 1; i--) {
			int32_t kind;
			memcpy(&kind, args + (i - 1) * ARG_SLOT, 4);
			if (!(kind & JS_INLINE)) {
				fromjsas(T, kind);
				lua_replace(T, base + i);
			}
		}
	} else {
		for (int i = nargs; i >= 1; i--) {
			fromjs(T);
			lua_replace(T, base + i);
		}
	}

	/* Lua calling JavaScript calling Lua, and so on, uses the C and JavaScript stacks, which mustn't run out in wasm */
	if (resumes > MAX_NESTING) {
		static const char deep[] = "calls between Lua and JavaScript nested too deeply";
		js_push_string("", 0);
		js_push_string(deep, sizeof deep - 1);
		endthread(tid, T, 0);
		return -2;
	}

	int nres;
	/* nested in another call, it counts that one's C calls as its own, as both use the one C stack */
	int status = lua_resume(T, wl_running, nargs, &nres);
	if (status == LUA_YIELD) {
		if (nres == 3 && lua_touserdata(T, -3) == &AWAIT) {
			tojs(T, -2, 0);
			JsRef *promise = testref(T, -2);
			if (promise && lua_toboolean(T, -1)) {
				/*
				** Only the call that waits held this promise, so the host's wait becomes all that keeps it: when nothing
				** can settle it any more (its request was cancelled), the host's collector finds the wait and drops the
				** thread, which a reference held here would keep for good
				*/
				releaseref(promise);
			}
			lua_pop(T, nres);
			return -1;
		}
		js_push_string("", 0);
		js_push_string("attempt to yield from outside a coroutine", 41);
		endthread(tid, T, 0);
		return -2;
	}

	int32_t result = nres;
	if (status == LUA_OK) {
		int first = lua_gettop(T) - nres + 1;
		int top = lua_gettop(T);
		int protect = 0;
		for (int i = first; i <= top; i++) {
			protect = protect || !simple(T, i);
		}
		if (protect) {
			lua_pushcfunction(T, pushresults);
			lua_insert(T, first);
			status = lua_pcall(T, nres, 1, 0);
			if (status == LUA_OK) {
				result = (int32_t)lua_tointeger(T, -1);
			}
		} else {
			for (int i = first; i <= top; i++) {
				tojs(T, i, 0);
			}
		}
	}
	if (status != LUA_OK) {
		pusherror(T);
		result = -2;
	}
	endthread(tid, T, status == LUA_OK);
	return result;
}

/*
** Ends a thread waiting on a promise that nothing can settle any more, closing its <close> variables. Counted as a
** resume, as what they run may call the host and be called back.
*/
EXPORT(wl_thread_drop) void wl_thread_drop(int32_t tid) {
	enc.len = 0;
	dropfunctions(0);
	resumes++;
	endthread(tid, getthread(tid), 0);
	resumes--;
	flushreleased();
}

/* Releases a Lua function the host no longer holds */
EXPORT(wl_unref) void wl_unref(int32_t ref) {
	luaL_unref(mainL, LUA_REGISTRYINDEX, ref);
}
