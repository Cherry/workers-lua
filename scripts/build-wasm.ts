// Builds wasm/lua.wasm: the Lua VM and the JavaScript bridge (csrc/), compiled with wasi-sdk. Lua and wasi-sdk are
// downloaded once into .cache (or $WORKERS_LUA_CACHE) and checked against pinned SHA-256 digests.
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const cacheDir = process.env.WORKERS_LUA_CACHE ?? path.join(root, '.cache');
// --opt, --cold-opt and --out are for comparing builds; --names keeps function names, for size profiles
const { values: flags } = parseArgs({
	options: {
		'debug': { type: 'boolean', default: false },
		'names': { type: 'boolean', default: false },
		'opt': { type: 'string', default: 'O2' },
		'cold-opt': { type: 'string', default: 'Oz' },
		'out': { type: 'string', default: path.join(root, 'wasm', 'lua.wasm') },
	},
});
const outFile = path.resolve(flags.out);

const LUA = {
	version: '5.5.1',
	url: 'https://www.lua.org/ftp/lua-5.5.1.tar.gz',
	sha256: '1c4b4068d67061f2a2231ad2b5422e77acea1487ea9890f6320af614f4373dce',
};

const WASI_SDK_VERSION = '35';
const WASI_SDK_ASSETS: Record<string, { name: string; sha256: string; }> = {
	'linux-x64': { name: 'wasi-sdk-35.0-x86_64-linux.tar.gz', sha256: '92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72' },
	'linux-arm64': { name: 'wasi-sdk-35.0-arm64-linux.tar.gz', sha256: '9f80f1cf1a9fcbcd205a9ac1f0a73b3e979b1f21a91838969429a4fd6401c76d' },
	'darwin-x64': { name: 'wasi-sdk-35.0-x86_64-macos.tar.gz', sha256: '6499bc021cfe4d9130505ea54e3fa2334c994db8839051fb400eefbbe55f3b52' },
	'darwin-arm64': { name: 'wasi-sdk-35.0-arm64-macos.tar.gz', sha256: '257b6c4cf1fa06006418c59e7c53a5ccf7d7020a8f18698ddef5550c17db3109' },
	'win32-x64': { name: 'wasi-sdk-35.0-x86_64-windows.tar.gz', sha256: '1b7b1a913800d15a033e70ec0d2ea5809023e683e08d0d57fd88c752545935ab' },
	'win32-arm64': { name: 'wasi-sdk-35.0-arm64-windows.tar.gz', sha256: '954213d3a1dd008ae82d0b028a1721f51dc1dd4c41b1ec12595b8c7ebff4e7c5' },
};

// The standalone interpreter and compiler have their own main(), and the VM is all we embed
const LUA_EXCLUDE = new Set(['lua.c', 'luac.c']);

// Lua's compiler, which lua-core.wasm leaves out for csrc/core/noparser.c
const COMPILER = new Set(['lparser.c', 'lcode.c']);

// What runs on every request: the interpreter, its data structures and the bridge, optimized for speed. The rest (the
// compiler, chunk dumps and most of the standard library) is optimized for size, since it's most of the code.
const HOT = new Set([
	'alloc.c',
	'aot.c',
	'baseline.c',
	'bridge.c',
	'format.c',
	'lapi.c',
	'lauxlib.c',
	'ldo.c',
	'lfunc.c',
	'lgc.c',
	'lmem.c',
	'lobject.c',
	'lstate.c',
	'lstring.c',
	'lstrlib.c',
	'ltable.c',
	'ltablib.c',
	'ltm.c',
	'lvm.c',
	'sort.c',
	'string.c',
]);

const run = promisify(execFile);

// Changes to the pristine Lua sources, applied to copies. Each replaces text that must appear exactly once, so a new Lua
// release that moves it fails the build rather than building without the change.
interface Patch {
	file: string;
	why: string;
	replacements: [from: string, to: string][];
}

const PATCHES: Patch[] = [
	{
		file: 'ldump.c',
		why: 'adds a strip mode 2 that keeps line numbers and the chunk name (not local or upvalue names), for the library\'s frames in error stacks',
		replacements: [
			['n = (D->strip) ? 0 : f->sizelineinfo;', 'n = (D->strip == 1) ? 0 : f->sizelineinfo;'],
			['n = (D->strip) ? 0 : f->sizeabslineinfo;', 'n = (D->strip == 1) ? 0 : f->sizeabslineinfo;'],
			['dumpString(D, D->strip ? NULL : f->source);', 'dumpString(D, D->strip == 1 ? NULL : f->source);'],
		],
	},
	{
		file: 'lstrlib.c',
		why: 'lets string.dump(f, 2) choose ldump.c\'s strip mode 2, where stock Lua strips everything for any true value',
		replacements: [
			['int strip = lua_toboolean(L, 2);', 'int strip = (lua_isinteger(L, 2) && lua_tointeger(L, 2) == 2) ? 2 : lua_toboolean(L, 2);'],
		],
	},
	{
		file: 'lbaselib.c',
		why: 'names next and the ipairs iterator, for lvm.c to step them without a call',
		replacements: [
			['static int luaB_next (lua_State *L) {', '#define luaB_next wl_next\nint wl_next (lua_State *L) {'],
			['static int ipairsaux (lua_State *L) {', '#define ipairsaux wl_ipairsaux\nint wl_ipairsaux (lua_State *L) {'],
		],
	},
	{
		file: 'lvm.c',
		why: 'steps pairs and ipairs loops over tables in place, rather than calling next or the ipairs iterator each time; returns to lua_resume when a C function it called, or tail called, yielded by returning (ldo.c); and joins a short string and a number without making the number a string first',
		replacements: [
			[
				'void luaV_concat (lua_State *L, int total) {\n  if (total == 1)\n    return;  /* "all" values already concatenated */\n  do {\n    StkId top = L->top.p;\n    int n = 2;  /* number of elements handled in this pass (at least 2) */\n    if (',
				[
					'/* A short string and a number joined into a short string, without interning the number as a string first */',
					'static int wl_concatnumber (lua_State *L, StkId top) {',
					'  TValue *a = s2v(top - 2);',
					'  TValue *b = s2v(top - 1);',
					'  char buff[LUAI_MAXSHORTLEN + LUA_N2SBUFFSZ];',
					'  size_t len;',
					'  if (ttisshrstring(a) && ttisnumber(b)) {',
					'    len = tsslen(tsvalue(a));',
					'    memcpy(buff, getshrstr(tsvalue(a)), len);',
					'    len += luaO_tostringbuff(b, buff + len);',
					'  }',
					'  else if (ttisnumber(a) && ttisshrstring(b)) {',
					'    size_t lb = tsslen(tsvalue(b));',
					'    len = luaO_tostringbuff(a, buff);',
					'    if (len + lb > LUAI_MAXSHORTLEN)',
					'      return 0;',
					'    memcpy(buff + len, getshrstr(tsvalue(b)), lb);',
					'    len += lb;',
					'  }',
					'  else',
					'    return 0;',
					'  if (len > LUAI_MAXSHORTLEN)',
					'    return 0;',
					'  setsvalue2s(L, top - 2, luaS_newlstr(L, buff, len));',
					'  return 1;',
					'}',
					'',
					'void luaV_concat (lua_State *L, int total) {',
					'  if (total == 1)',
					'    return;  /* "all" values already concatenated */',
					'  do {',
					'    StkId top = L->top.p;',
					'    int n = 2;  /* number of elements handled in this pass (at least 2) */',
					'    if (total == 2 && wl_concatnumber(L, top))',
					'      ;  /* joined */',
					'    else if (',
				].join('\n'),
			],
			[
				'        if ((newci = luaD_precall(L, ra, nresults)) == NULL)\n          updatetrap(ci);  /* C call; nothing else to be done */\n',
				'        if ((newci = luaD_precall(L, ra, nresults)) == NULL) {\n          if (l_unlikely(L->status == LUA_YIELD))  /* yielded by returning */\n            return;\n          updatetrap(ci);  /* C call; nothing else to be done */\n        }\n',
			],
			[
				'        if ((n = luaD_pretailcall(L, ci, ra, b, delta)) < 0)  /* Lua function? */\n          goto startfunc;  /* execute the callee */\n',
				'        if ((n = luaD_pretailcall(L, ci, ra, b, delta)) < 0) {  /* Lua function? */\n          if (l_unlikely(L->status == LUA_YIELD))  /* a C function that yielded by returning */\n            return;\n          goto startfunc;  /* execute the callee */\n        }\n',
			],
			['#include "lvm.h"\n', '#include "lvm.h"\n\nint wl_next (lua_State *L);\nint wl_ipairsaux (lua_State *L);\n'],
			[
				'        StkId ra = RA(i);\n        setobjs2s(L, ra + 5, ra + 3);  /* copy the control variable */\n',
				[
					'        StkId ra = RA(i);',
					'        if (ttislcf(s2v(ra)) && ttistable(s2v(ra + 1))) {',
					'          lua_CFunction f = fvalue(s2v(ra));',
					'          Table *t = hvalue(s2v(ra + 1));',
					'          int done = 0;',
					'          if (f == wl_ipairsaux && ttisinteger(s2v(ra + 3))) {',
					'            lua_Integer n = intop(+, ivalue(s2v(ra + 3)), 1);',
					'            lu_byte tag;',
					'            luaH_fastgeti(t, n, s2v(ra + 4), tag);',
					'            if (!tagisempty(tag)) {',
					'              setivalue(s2v(ra + 3), n);',
					'              done = 1;',
					'            }',
					'            else if (fasttm(L, t->metatable, TM_INDEX) == NULL) {',
					'              setnilvalue(s2v(ra + 3));',
					'              done = 1;',
					'            }',
					'          }',
					'          else if (f == wl_next) {',
					'            int more;',
					'            savepc(ci);  /* an invalid key raises an error */',
					'            more = luaH_next(L, t, ra + 3);',
					'            if (!more)',
					'              setnilvalue(s2v(ra + 3));',
					'            done = 1;',
					'          }',
					'          if (done) {',
					'            int k;',
					'            for (k = 2; k < GETARG_C(i); k++)',
					'              setnilvalue(s2v(ra + 3 + k));',
					'            i = *(pc++);',
					'            lua_assert(GET_OPCODE(i) == OP_TFORLOOP && ra == RA(i));',
					'            goto l_tforloop;',
					'          }',
					'        }',
					'        setobjs2s(L, ra + 5, ra + 3);  /* copy the control variable */',
					'',
				].join('\n'),
			],
		],
	},
	{
		file: 'lvm.c',
		why: 'runs functions compiled ahead of time to wasm (csrc/baseline.c) from where the interpreter is, at a function\'s start, after calls and at loop back-edges; and exports the steps of for loops and closures they use',
		replacements: [
			[
				'#include "lvm.h"\n',
				[
					'#include "lvm.h"',
					'',
					'#define WL_PF_BASE 0x40',
					'int wl_base_run (lua_State *L, CallInfo *ci);',
					'',
					'/* runs the function\'s compiled code from pc, if it has some, going on where that leaves off */',
					'#define wl_baseenter() \\',
					'  if (l_unlikely(cl->p->flag & WL_PF_BASE) && !trap) { \\',
					'    savepc(ci); \\',
					'    int wl_r = wl_base_run(L, ci); \\',
					'    if (wl_r == 1) return;  /* yielded */ \\',
					'    if (wl_r == 2) { ci = L->ci; goto startfunc; }  /* called a Lua function */ \\',
					'    pc = ci->u.l.savedpc; updatebase(ci); updatetrap(ci); }',
					'',
				].join('\n'),
			],
			['  base = ci->func.p + 1;\n  /* main loop of interpreter */\n', '  base = ci->func.p + 1;\n  wl_baseenter();\n  /* main loop of interpreter */\n'],
			['          updatetrap(ci);  /* C call; nothing else to be done */\n', '          updatetrap(ci);  /* C call; nothing else to be done */\n          wl_baseenter();\n'],
			['        updatetrap(ci);  /* allows a signal to break the loop */\n', '        updatetrap(ci);  /* allows a signal to break the loop */\n        wl_baseenter();\n'],
			['          pc -= GETARG_Bx(i);  /* jump back */\n        vmbreak;\n      }}', '          pc -= GETARG_Bx(i);  /* jump back */\n        wl_baseenter();\n        vmbreak;\n      }}'],
			['      vmcase(OP_JMP) {\n        dojump(ci, i, 0);\n        vmbreak;', '      vmcase(OP_JMP) {\n        dojump(ci, i, 0);\n        wl_baseenter();\n        vmbreak;'],
			['        updatebase(ci);  /* function has new base after adjustment */\n        vmbreak;', '        updatebase(ci);  /* function has new base after adjustment */\n        wl_baseenter();\n        vmbreak;'],
			[
				'      vmcase(OP_EXTRAARG) {\n        lua_assert(0);\n        vmbreak;\n      }\n    }\n  }\n}\n',
				[
					'      vmcase(OP_EXTRAARG) {',
					'        lua_assert(0);',
					'        vmbreak;',
					'      }',
					'    }',
					'  }',
					'}',
					'',
					'int wl_forprep (lua_State *L, StkId ra) { return forprep(L, ra); }',
					'int wl_floatforloop (lua_State *L, StkId ra) { return floatforloop(L, ra); }',
					'void wl_pushclosure (lua_State *L, Proto *p, UpVal **encup, StkId base, StkId ra) { pushclosure(L, p, encup, base, ra); }',
					'',
				].join('\n'),
			],
		],
	},
	{
		file: 'lstring.c',
		why: 'hashes with wyhash32 (public domain), eight bytes at a time, and checks the cached hash before comparing bytes when interning short strings',
		replacements: [
			[
				'static unsigned luaS_hash (const char *str, size_t l, unsigned seed) {\n  unsigned int h = seed ^ cast_uint(l);\n  for (; l > 0; l--)\n    h ^= ((h<<5) + (h>>2) + cast_byte(str[l - 1]));\n  return h;\n}',
				[
					'static unsigned int wl_read32 (const char *p) {',
					'  unsigned int w;',
					'  memcpy(&w, p, 4);',
					'  return w;',
					'}',
					'',
					'static void wl_mix (unsigned int *a, unsigned int *b) {',
					'  unsigned long long product = (unsigned long long)(*a ^ 0x53c5ca59u) * (*b ^ 0x74743c1bu);',
					'  *a = (unsigned int)product;',
					'  *b = (unsigned int)(product >> 32);',
					'}',
					'',
					'/* wyhash32: both sides of each multiplication depend on the seed, so which strings collide does too */',
					'static unsigned luaS_hash (const char *str, size_t l, unsigned seed) {',
					'  unsigned int a = seed;',
					'  unsigned int b = cast_uint(l);',
					'  wl_mix(&a, &b);',
					'  for (; l > 8; l -= 8, str += 8) {',
					'    a ^= wl_read32(str);',
					'    b ^= wl_read32(str + 4);',
					'    wl_mix(&a, &b);',
					'  }',
					'  if (l >= 4) {',
					'    a ^= wl_read32(str);',
					'    b ^= wl_read32(str + l - 4);',
					'  }',
					'  else if (l > 0)',
					'    a ^= ((unsigned int)cast_byte(str[0]) << 16) | ((unsigned int)cast_byte(str[l >> 1]) << 8) | cast_byte(str[l - 1]);',
					'  wl_mix(&a, &b);',
					'  wl_mix(&a, &b);',
					'  return a ^ b;',
					'}',
				].join('\n'),
			],
			[
				'    if (l == cast_uint(ts->shrlen) &&\n        (memcmp(str, getshrstr(ts), l * sizeof(char)) == 0)) {',
				'    if (ts->hash == h && l == cast_uint(ts->shrlen) &&\n        (memcmp(str, getshrstr(ts), l) == 0)) {',
			],
		],
	},
	{
		file: 'lobject.c',
		why: 'writes integers as text two digits at a time, rather than through snprintf',
		replacements: [
			[
				'unsigned luaO_tostringbuff (const TValue *obj, char *buff) {\n',
				[
					'static const char wl_digits200[201] = "00010203040506070809101112131415161718192021222324252627282930313233343536373839404142434445464748495051525354555657585960616263646566676869707172737475767778798081828384858687888990919293949596979899";',
					'int wl_int2str (char *buff, lua_Integer i) {',
					'  char tmp[24];',
					'  char *p = tmp + 24;',
					'  lua_Unsigned u = (i < 0) ? 0u - l_castS2U(i) : l_castS2U(i);',
					'  /* 32-bit division where it fits, which wasm does by multiplying rather than dividing */',
					'  if (u <= 0xffffffffu) {',
					'    unsigned int w = (unsigned int)u;',
					'    while (w >= 100u) {',
					'      unsigned int r = (w % 100u) * 2u;',
					'      w /= 100u;',
					'      p -= 2;',
					'      p[0] = wl_digits200[r];',
					'      p[1] = wl_digits200[r + 1];',
					'    }',
					'    if (w >= 10u) {',
					'      unsigned int r = w * 2u;',
					'      p -= 2;',
					'      p[0] = wl_digits200[r];',
					'      p[1] = wl_digits200[r + 1];',
					'    } else {',
					'      *--p = cast_char(\'0\' + w);',
					'    }',
					'  }',
					'  else {',
					'    while (u >= 100u) {',
					'      unsigned int r = (unsigned int)(u % 100u) * 2u;',
					'      u /= 100u;',
					'      p -= 2;',
					'      p[0] = wl_digits200[r];',
					'      p[1] = wl_digits200[r + 1];',
					'    }',
					'    if (u >= 10u) {',
					'      unsigned int r = (unsigned int)u * 2u;',
					'      p -= 2;',
					'      p[0] = wl_digits200[r];',
					'      p[1] = wl_digits200[r + 1];',
					'    } else {',
					'      *--p = cast_char(\'0\' + u);',
					'    }',
					'  }',
					'  if (i < 0)',
					'    *--p = \'-\';',
					'  int len = (int)((tmp + 24) - p);',
					'  memcpy(buff, p, (size_t)len);',
					String.raw`  buff[len] = '\0';`,
					'  return len;',
					'}',
					'',
					'unsigned luaO_tostringbuff (const TValue *obj, char *buff) {',
					'',
				].join('\n'),
			],
			['    len = lua_integer2str(buff, LUA_N2SBUFFSZ, ivalue(obj));\n', '    len = wl_int2str(buff, ivalue(obj));\n'],
		],
	},
	{
		file: 'ltablib.c',
		why: 'joins a table of strings without a metatable by measuring it first and writing the result once',
		replacements: [
			[
				'#include "llimits.h"\n',
				'#include "llimits.h"\n#include "lgc.h"\n#include "lobject.h"\n#include "lstate.h"\n#include "lstring.h"\n#include "ltable.h"\n',
			],
			[
				'static int tconcat (lua_State *L) {\n',
				[
					'/* table.concat when every item is a string in a table without a metatable, or 0 to take the general way */',
					'static int wl_concatstrings (lua_State *L, lua_Integer first, lua_Integer last,',
					'                             const char *sep, size_t lsep) {',
					'  const TValue *o = s2v(L->ci->func.p + 1);',
					'  Table *t;',
					'  size_t total = 0;',
					'  lua_Unsigned k, d;  /* d is last - first, counted unsigned so any range of integers fits */',
					'  TString *ts;',
					'  char *out;',
					'  char buff[LUAI_MAXSHORTLEN];',
					'  if (first > last || !ttistable(o) || hvalue(o)->metatable != NULL)',
					'    return 0;',
					'  t = hvalue(o);',
					'  d = l_castS2U(last) - l_castS2U(first);',
					'  if (first >= 1 && last <= (lua_Integer)t->asize) {',
					'    unsigned int ufirst = (unsigned int)(first - 1);',
					'    unsigned int ulast = (unsigned int)(last - 1);',
					'    lu_byte *tags = getArrTag(t, 0);',
					'    for (unsigned int u = ufirst; u <= ulast; u++) {',
					'      lu_byte tag = tags[u];',
					'      if ((tag & 0x0f) != LUA_TSTRING)',
					'        return 0;',
					'      TString *s = gco2ts(getArrVal(t, u)->gc);',
					'      size_t l = (s->shrlen >= 0) ? (size_t)s->shrlen : s->u.lnglen;',
					'      if (l > MAX_SIZE - sizeof(TString) - total)',
					'        return 0;',
					'      total += l;',
					'    }',
					'    size_t seps = (size_t)(ulast - ufirst);',
					'    if (lsep > 0 && seps > (MAX_SIZE - sizeof(TString) - total) / lsep)',
					'      return 0;',
					'    total += seps * lsep;',
					'    if (total <= LUAI_MAXSHORTLEN)',
					'      out = buff;',
					'    else {',
					'      ts = luaS_createlngstrobj(L, total);',
					'      out = getlngstr(ts);',
					'    }',
					'    char sep0 = lsep == 1 ? sep[0] : 0;',
					'    for (unsigned int u = ufirst; u <= ulast; u++) {',
					'      TString *s = gco2ts(getArrVal(t, u)->gc);',
					'      if (s->shrlen >= 0) {',
					'        size_t l = (size_t)s->shrlen;',
					'        memcpy(out, getshrstr(s), l);',
					'        out += l;',
					'      }',
					'      else {',
					'        size_t l = s->u.lnglen;',
					'        memcpy(out, getlngstr(s), l);',
					'        out += l;',
					'      }',
					'      if (u < ulast) {',
					'        if (lsep == 1)',
					'          *out++ = sep0;',
					'        else if (lsep > 1) {',
					'          memcpy(out, sep, lsep);',
					'          out += lsep;',
					'        }',
					'      }',
					'    }',
					'  }',
					'  else {',
					'    for (k = 0; ; k++) {',
					'      TValue v;',
					'      lu_byte tag;',
					'      size_t l;',
					'      luaH_fastgeti(t, l_castU2S(l_castS2U(first) + k), &v, tag);',
					'      if (tagisempty(tag) || !ttisstring(&v))',
					'        return 0;',
					'      l = tsslen(tsvalue(&v)) + (k < d ? lsep : 0);',
					'      if (l > MAX_SIZE - sizeof(TString) - total)',
					'        return 0;',
					'      total += l;',
					'      if (k == d)',
					'        break;',
					'    }',
					'    if (total <= LUAI_MAXSHORTLEN)',
					'      out = buff;',
					'    else {',
					'      ts = luaS_createlngstrobj(L, total);',
					'      out = getlngstr(ts);',
					'    }',
					'    for (k = 0; ; k++) {',
					'      TValue v;',
					'      lu_byte tag;',
					'      size_t l;',
					'      luaH_fastgeti(t, l_castU2S(l_castS2U(first) + k), &v, tag);',
					'      (void)tag;',
					'      l = tsslen(tsvalue(&v));',
					'      memcpy(out, getstr(tsvalue(&v)), l);',
					'      out += l;',
					'      if (k == d)',
					'        break;',
					'      memcpy(out, sep, lsep);',
					'      out += lsep;',
					'    }',
					'  }',
					'  if (total <= LUAI_MAXSHORTLEN)',
					'    ts = luaS_newlstr(L, buff, total);',
					'  setsvalue2s(L, L->top.p, ts);',
					'  L->top.p++;',
					'  luaC_checkGC(L);',
					'  return 1;',
					'}',
					'',
					'static int tconcat (lua_State *L) {',
					'',
				].join('\n'),
			],
			[
				'  last = luaL_optinteger(L, 4, last);\n  luaL_buffinit(L, &b);\n',
				'  last = luaL_optinteger(L, 4, last);\n  if (wl_concatstrings(L, i, last, sep, lsep))\n    return 1;\n  luaL_buffinit(L, &b);\n',
			],
		],
	},
	{
		file: 'ltablib.c',
		why: 'sorts arrays of only integers, only floats or only strings, without a comparison function, as C values (csrc/sort.c)',
		replacements: [
			['static int sort (lua_State *L) {\n', 'int wl_sortplain (lua_State *L, lua_Integer count);\n\nstatic int sort (lua_State *L) {\n'],
			[
				'    lua_settop(L, 2);  /* make sure there are two arguments */\n    auxsort(',
				'    lua_settop(L, 2);  /* make sure there are two arguments */\n    if (lua_isnil(L, 2) && wl_sortplain(L, n))\n      return 0;\n    auxsort(',
			],
		],
	},
	{
		file: 'lgc.c',
		why: 'releases a collected JsValue\'s host object directly (csrc/bridge.c), rather than through a protected call of its __gc',
		replacements: [
			['static void GCTM (lua_State *L) {\n', 'int wl_collectref (const Udata *u);\n\nstatic void GCTM (lua_State *L) {\n'],
			[
				'  setgcovalue(L, &v, udata2finalize(g));\n',
				'  setgcovalue(L, &v, udata2finalize(g));\n  if (ttisfulluserdata(&v) && wl_collectref(uvalue(&v)))\n    return;\n',
			],
		],
	},
	{
		file: 'lstate.h',
		why: 'remembers the C call depth of the Lua code lua_resume runs, for lua_yieldk to see it has no C frames to unwind',
		replacements: [
			[
				'  l_uint32 nCcalls;  /* number of nested non-yieldable or C calls */\n',
				'  l_uint32 nCcalls;  /* number of nested non-yieldable or C calls */\n  l_uint32 wl_resumecalls;  /* nCcalls in the code lua_resume runs */\n',
			],
		],
	},
	{
		file: 'ldo.c',
		why: 'calls Lua functions with an ahead-of-time compiled kernel through it (csrc/aot.c); and a yield from a C function the resumed Lua code called returns to lua_resume, rather than throwing, which in wasm is slow',
		replacements: [
			['#include "lzio.h"\n', '#include "lzio.h"\n\n#define WL_YIELDED (-1)  /* what lua_yieldk returns when it yields by returning */\n'],
			[
				'  n = (*f)(L);  /* do the actual call */\n  lua_lock(L);\n',
				'  n = (*f)(L);  /* do the actual call */\n  lua_lock(L);\n  if (l_unlikely(n == WL_YIELDED))  /* lua_resume finishes the call when it resumes */\n    return n;\n',
			],
			[
				'  while ((ci = L->ci) != &L->base_ci) {  /* something in the stack */\n',
				'  while ((ci = L->ci) != &L->base_ci && L->status == LUA_OK) {  /* something to run, not yielded */\n',
			],
			[
				'  L->nCcalls++;\n  luai_userstateresume(L, nargs);\n',
				'  L->nCcalls++;\n  L->wl_resumecalls = L->nCcalls;\n  luai_userstateresume(L, nargs);\n',
			],
			[
				'  status = precover(L, status);\n',
				'  status = precover(L, status);\n  if (status == LUA_OK && L->status == LUA_YIELD)  /* yielded by returning */\n    status = LUA_YIELD;\n',
			],
			[
				'      ci->u.c.ctx = ctx;  /* save context */\n    luaD_throw(L, LUA_YIELD);\n',
				'      ci->u.c.ctx = ctx;  /* save context */\n    if (L->nCcalls == L->wl_resumecalls) {  /* called straight from the resumed code */\n      lua_unlock(L);\n      return WL_YIELDED;\n    }\n    luaD_throw(L, LUA_YIELD);\n',
			],
			[
				'#include "lzio.h"\n',
				'#include "lzio.h"\n\n#define WL_PF_AOT 0x80\nint wl_aot_precall (lua_State *L, StkId func, int wanted);\nint wl_aot_pretailcall (lua_State *L, StkId func);\n',
			],
			[
				'      Proto *p = clLvalue(s2v(func))->p;\n      int fsize = p->maxstacksize;  /* frame size */\n',
				'      Proto *p = clLvalue(s2v(func))->p;\n      int fsize = p->maxstacksize;  /* frame size */\n      if (l_unlikely(p->flag & WL_PF_AOT)) {\n        int n = wl_aot_pretailcall(L, func);\n        if (n >= 0)\n          return n;\n      }\n',
			],
			[
				'      Proto *p = clLvalue(s2v(func))->p;\n      int narg = cast_int(L->top.p - func) - 1;  /* number of real arguments */\n',
				'      Proto *p = clLvalue(s2v(func))->p;\n      if (l_unlikely(p->flag & WL_PF_AOT) &&\n          wl_aot_precall(L, func, get_nresults(status)))\n        return NULL;\n      int narg = cast_int(L->top.p - func) - 1;  /* number of real arguments */\n',
			],
		],
	},
];

/**
 * Copies the Lua sources into dir with the patches applied, all of them, so a patched header is the one every source
 * includes (a header includes its neighbours before anything on the include path).
 */
function patchLua(luaDir: string, dir: string): void {
	fs.rmSync(dir, { recursive: true, force: true });
	fs.cpSync(luaDir, dir, { recursive: true });
	for (const { file, why, replacements } of PATCHES) {
		// the copy, so a file can have more than one entry
		let text = fs.readFileSync(path.join(dir, file), 'utf8');
		for (const [from, to] of replacements) {
			if (text.split(from).length !== 2) {
				throw new Error(`Patching ${file} (${why}) failed: expected one match for ${JSON.stringify(from.slice(0, 60))}`);
			}
			text = text.replace(from, () => to);
		}
		fs.writeFileSync(path.join(dir, file), text);
	}
}

async function download(url: string, sha256: string, dest: string): Promise<void> {
	console.log(`Downloading ${url}`);
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Downloading ${url} failed: ${response.status} ${response.statusText}`);
	}
	const bytes = Buffer.from(await response.arrayBuffer());
	const digest = createHash('sha256').update(bytes).digest('hex');
	if (digest !== sha256) {
		throw new Error(`Checksum mismatch for ${url}: expected ${sha256}, got ${digest}`);
	}
	fs.writeFileSync(dest, bytes);
}

// Downloads and extracts an archive into dir, once: dir only exists after a complete extraction.
async function fetchArchive(url: string, sha256: string, dir: string): Promise<void> {
	if (fs.existsSync(dir)) {
		return;
	}
	const staging = `${dir}.partial`;
	fs.rmSync(staging, { recursive: true, force: true });
	fs.mkdirSync(staging, { recursive: true });
	await download(url, sha256, path.join(staging, 'archive.tar.gz'));
	// a relative archive path, since GNU tar reads "C:\..." as a remote host
	const result = spawnSync('tar', ['-xzf', 'archive.tar.gz'], { cwd: staging, stdio: 'inherit' });
	if (result.status !== 0) {
		throw new Error(`Extracting ${url} failed`);
	}
	fs.rmSync(path.join(staging, 'archive.tar.gz'));
	fs.renameSync(staging, dir);
}

async function luaSources(): Promise<string> {
	const dir = path.join(cacheDir, `lua-${LUA.version}`);
	await fetchArchive(LUA.url, LUA.sha256, dir);
	return path.join(dir, `lua-${LUA.version}`, 'src');
}

async function wasiSdk(): Promise<string> {
	if (process.env.WASI_SDK_PATH) {
		return process.env.WASI_SDK_PATH;
	}
	const asset = WASI_SDK_ASSETS[`${process.platform}-${process.arch}`];
	if (!asset) {
		throw new Error(`wasi-sdk has no build for ${process.platform}-${process.arch}; set WASI_SDK_PATH to a local wasi-sdk ${WASI_SDK_VERSION}`);
	}
	const dir = path.join(cacheDir, `wasi-sdk-${WASI_SDK_VERSION}`);
	const url = `https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_VERSION}/${asset.name}`;
	await fetchArchive(url, asset.sha256, dir);
	return path.join(dir, asset.name.replace('.tar.gz', ''));
}

async function main(): Promise<void> {
	const [luaDir, sdk] = await Promise.all([luaSources(), wasiSdk()]);
	const clang = path.join(sdk, 'bin', process.platform === 'win32' ? 'clang.exe' : 'clang');

	const patchedDir = path.join(cacheDir, 'lua-patched');
	patchLua(luaDir, patchedDir);
	const sources = [
		...fs.readdirSync(patchedDir).filter(name => name.endsWith('.c') && !LUA_EXCLUDE.has(name)).map(name => path.join(patchedDir, name)),
		...fs.readdirSync(path.join(root, 'csrc')).filter(name => name.endsWith('.c')).map(name => path.join(root, 'csrc', name)),
	];

	const target = ['--target=wasm32-wasip1', `--sysroot=${path.join(sdk, 'share', 'wasi-sysroot')}`];
	const compileArgs = [
		...target,
		'-std=c17',
		'-Wall',
		`-I${patchedDir}`,
		// Lua raises errors with setjmp/longjmp, which wasm implements with exception handling
		'-mllvm',
		'-wasm-enable-sjlj',
		'-include',
		path.join(root, 'csrc', 'wasi_config.h'),
		// os.clock() uses clock()
		'-D_WASI_EMULATED_PROCESS_CLOCKS',
		...(flags.debug ? ['-O0', '-g'] : ['-flto']),
	];
	const objDir = path.join(cacheDir, 'obj');
	fs.rmSync(objDir, { recursive: true, force: true });
	fs.mkdirSync(objDir, { recursive: true });

	console.log(`Compiling Lua ${LUA.version} with wasi-sdk ${WASI_SDK_VERSION}`);
	const noParser = path.join(root, 'csrc', 'core', 'noparser.c');
	const objects = await Promise.all([...sources, noParser].map(async (source) => {
		const object = path.join(objDir, `${path.basename(source, '.c')}.o`);
		const level = HOT.has(path.basename(source)) ? flags.opt : flags['cold-opt'];
		const { stderr } = await run(clang, [...compileArgs, ...(flags.debug ? [] : [`-${level}`]), '-c', source, '-o', object]);
		process.stderr.write(stderr);
		return object;
	}));

	// Each build gets an id from what it links, which snapshots record, since a snapshot only fits the build that made it
	async function buildId(file: string, linked: string[]): Promise<string> {
		const hash = createHash('sha256').update(path.basename(file));
		for (const object of linked) {
			hash.update(fs.readFileSync(object));
		}
		const object = path.join(objDir, `build_id-${path.basename(file, '.wasm')}.o`);
		const id = `0x${hash.digest('hex').slice(0, 8)}u`;
		await run(clang, [...compileArgs, `-DWL_BUILD_ID=${id}`, '-c', path.join(root, 'csrc', 'core', 'build_id.c'), '-o', object]);
		return object;
	}

	async function link(file: string, objectsToLink: string[]): Promise<void> {
		const linked = [...objectsToLink, await buildId(file, objectsToLink)];
		const linkArgs = [
			...target,
			// a library loaded by the host, with no main()
			'-mexec-model=reactor',
			// link-time optimization generates the code, so it needs the setjmp/longjmp lowering too
			'-Wl,-mllvm,-wasm-enable-sjlj',
			'-lsetjmp',
			'-lwasi-emulated-process-clocks',
			// the parser and deeply nested calls recurse on the C stack, which defaults to 64 KiB
			'-Wl,-z,stack-size=1048576',
			// 2 GiB, so every address is a positive i32 in JavaScript (Workers allow an isolate 128 MB anyway)
			'-Wl,--max-memory=2147483648',
			// a snapshot leaves out the stack below it, which is free between calls
			'-Wl,--export=__stack_pointer',
			// a project's compiled Lua functions (kernels.wasm) add themselves to the function table
			'-Wl,--export-table',
			'-Wl,--growable-table',
			...(flags.debug ? ['-g'] : ['-O2', '-flto', flags.names ? '-Wl,--strip-debug' : '-Wl,--strip-all']),
			...linked,
			'-o',
			file,
		];
		fs.mkdirSync(path.dirname(file), { recursive: true });
		try {
			await run(clang, linkArgs);
		} catch (error) {
			throw new Error(`Linking ${path.basename(file)} failed`, { cause: error });
		}
		console.log(`Wrote ${path.relative(root, file)} (${Math.round(fs.statSync(file).size / 1024)} KiB)`);
	}

	const coreFile = outFile.replace(/\.wasm$/, '-core.wasm');
	const parserStub = path.join(objDir, 'noparser.o');
	await Promise.all([
		link(outFile, objects.filter(object => object !== parserStub)),
		link(coreFile, objects.filter(object => !COMPILER.has(`${path.basename(object, '.o')}.c`))),
	]);
}

await main();
