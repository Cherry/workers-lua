// Builds wasm/lua.wasm: the Lua VM and the JavaScript bridge (csrc/), compiled with wasi-sdk. Lua and wasi-sdk are
// downloaded once into .cache (or $WORKERS_LUA_CACHE) and checked against pinned SHA-256 digests. With --reference it
// builds what the tests compare that with instead: Lua as it's released, and its own test suite.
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
		'reference': { type: 'boolean', default: false },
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
const LUA_TESTS = {
	url: 'https://www.lua.org/tests/lua-5.5.1-tests.tar.gz',
	sha256: 'da07b543872dc0bb2ff12aabd0c248578d78df3eb6b67efdc537a46d455c7f31',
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
	'lcorolib.c',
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
	// for a bug in Lua itself or a result C's library gets wrong, which the reference build has fixed too
	fixes?: boolean;
	replacements: [from: string, to: string][];
}

const PATCHES: Patch[] = [
	{
		file: 'lobject.h',
		why: 'writes all 8 bytes of a value that is a pointer, as a CPU stalls when it reads 8 bytes just after 4 of them were written',
		replacements: [
			['#define val_(o)		((o)->value_)\n', '#define val_(o)		((o)->value_)\n#define wl_setpointer(io,x)	(val_(io).i = cast(lua_Integer, cast(size_t, (x))))\n'],
			...['LUA_VTHREAD', 'LUA_VUSERDATA', 'LUA_VLCL', 'LUA_VCCL', 'LUA_VTABLE'].map((tag): [string, string] => [
				`val_(io).gc = obj2gco(x_); settt_(io, ctb(${tag}));`,
				`wl_setpointer(io, obj2gco(x_)); settt_(io, ctb(${tag}));`,
			]),
			['val_(io).gc = obj2gco(x_); settt_(io, ctb(x_->tt));', 'wl_setpointer(io, obj2gco(x_)); settt_(io, ctb(x_->tt));'],
			['val_(io).gc = i_g; settt_', 'wl_setpointer(io, i_g); settt_'],
			['val_(io).p=(x); settt_', 'wl_setpointer(io, x); settt_'],
			['val_(io).f=(x); settt_', 'wl_setpointer(io, x); settt_'],
		],
	},
	{
		file: 'lobject.h',
		why: 'gives a prototype the function table indices of its compiled code (csrc/baseline.c) and its kernel (csrc/aot.c)',
		replacements: [
			['  GCObject *gclist;\n} Proto;', '  GCObject *gclist;\n  unsigned int wl_code;\n  unsigned int wl_kernel;\n  unsigned int wl_direct;  /* wl_code, when there is no kernel to try first */\n  unsigned int wl_misses;  /* calls in a row that the kernel turned down */\n} Proto;'],
		],
	},
	{
		file: 'lfunc.c',
		why: 'starts prototypes without compiled code, and drops the constructor templates of those freed',
		replacements: [
			['void luaF_freeproto (lua_State *L, Proto *f) {\n', 'void wl_freetemplates (const Proto *p);\n\nvoid luaF_freeproto (lua_State *L, Proto *f) {\n  wl_freetemplates(f);\n'],
			['  f->source = NULL;\n  return f;', '  f->source = NULL;\n  f->wl_code = 0;\n  f->wl_kernel = 0;\n  f->wl_direct = 0;\n  f->wl_misses = 0;\n  return f;'],
		],
	},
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
			['static int str_byte (lua_State *L) {', '#define str_byte wl_byte\nint wl_byte (lua_State *L) {'],
			['static int str_sub (lua_State *L) {', '#define str_sub wl_sub\nint wl_sub (lua_State *L) {'],
			['int strip = lua_toboolean(L, 2);', 'int strip = (lua_isinteger(L, 2) && lua_tointeger(L, 2) == 2) ? 2 : lua_toboolean(L, 2);'],
		],
	},
	{
		file: 'lstrlib.c',
		why: 'takes a string position past 2^32 as past the string\'s end, where a 32-bit size_t wraps it round to one inside the string, or to the byte before it',
		fixes: true,
		replacements: [
			['  if (pos > 0)\n    return (size_t)pos;\n  else if (pos == 0)', '  if (pos > 0)\n    return (pos - 1 > (lua_Integer)len) ? len + 2 : (size_t)pos;\n  else if (pos == 0)'],
		],
	},
	{
		file: 'lstrlib.c',
		why: 'scans classes and greedy captures directly (csrc/pattern.h) and substitutes bytes from plain tables (csrc/substitute.h)',
		replacements: [
			[
				'  int level;  /* total number of captures (finished or unfinished) */\n',
				'  int level;  /* total number of captures (finished or unfinished) */\n#define WL_SETS 4\n  struct {\n    const char *at;  /* where the set is in the pattern */\n    unsigned bits[8];\n  } sets[WL_SETS];\n  int nextset;\n',
			],
			['  ms->p_end = p + lp;\n', '  ms->p_end = p + lp;\n  ms->nextset = 0;\n  for (int i = 0; i < WL_SETS; i++)\n    ms->sets[i].at = NULL;\n'],
			// leaves out match_class, matchbracketclass and singlematch, then max_expand
			['static int match_class (int c, int cl) {\n', '#include "pattern.h"\n#if 0\nstatic int match_class (int c, int cl) {\n'],
			['static const char *matchbalance (', '#endif\nstatic const char *matchbalance ('],
			['static const char *max_expand (', '#if 0\nstatic const char *max_expand ('],
			['static const char *min_expand (', '#endif\nstatic const char *min_expand ('],
			[
				'        const char *ep = classend(ms, p);  /* points to optional suffix */\n',
				'        const char *ep = classend(ms, p);  /* points to optional suffix */\n        if (*ep == \'+\') {\n          s = wl_expand(ms, s, p, ep, 1);\n          break;\n        }\n',
			],
			['            case \'+\':  /* 1 or more repetitions */\n              s++;  /* 1 match already done */\n              /* FALLTHROUGH */\n', ''],
			['              s = max_expand(ms, s, p, ep);\n', '              s = wl_expand(ms, s, p, ep, 0);\n'],
			['    do {\n      const char *res;\n      reprepstate(&ms);\n', '    do {\n      const char *res;\n      if (!anchor)\n        s1 = wl_skip(&ms, s1, p);\n      reprepstate(&ms);\n'],
			['    const char *e;\n    reprepstate(&gm->ms);\n', '    const char *e;\n    src = wl_skip(&gm->ms, src, gm->p);\n    reprepstate(&gm->ms);\n'],
			[
				'    if ((e = match(&gm->ms, src, gm->p)) != NULL && e != gm->lastmatch) {',
				'    e = wl_captures(&gm->ms, src, gm->p);\n    if (e == NULL) e = match(&gm->ms, src, gm->p);\n    if (e != NULL && e != gm->lastmatch) {',
			],
			['static int str_gsub (lua_State *L) {', '#include "substitute.h"\n\nstatic int str_gsub (lua_State *L) {'],
			[
				'  prepstate(&ms, L, src, srcl, p, lp);\n  while (n < max_s) {',
				'  prepstate(&ms, L, src, srcl, p, lp);\n  if (!anchor && tr == LUA_TTABLE && max_s > 0 && wl_substitute(&ms, p, max_s))\n    return 2;\n  while (n < max_s) {',
			],
			[
				'    const char *e;\n    reprepstate(&ms);  /* (re)prepare state for new match */\n',
				'    const char *e;\n    const char *from = anchor ? src : wl_skip(&ms, src, p);\n    if (from != src) {\n      luaL_addlstring(&b, src, ct_diff2sz(from - src));\n      src = from;\n    }\n    reprepstate(&ms);  /* (re)prepare state for new match */\n',
			],
		],
	},
	{
		file: 'ldo.c',
		why: 'enters a compiled function (csrc/baseline.c) that C calls without starting the interpreter for it',
		replacements: [
			['l_sinline void ccall (lua_State *L,', 'int wl_resume (lua_State *L, CallInfo *ci);\nint wl_call (lua_State *L, StkId func, int nresults);\nvoid wl_execute (lua_State *L, CallInfo *ci);\n\nl_sinline void ccall (lua_State *L,'],
			['  if ((ci = luaD_precall(L, func, nResults)) != NULL) {  /* Lua function? */\n    ci->callstatus |= CIST_FRESH;', '  if (wl_call(L, func, nResults))\n    ;  /* called */\n  else if ((ci = luaD_precall(L, func, nResults)) != NULL) {  /* Lua function? */\n    ci->callstatus |= CIST_FRESH;'],
			['    luaV_execute(L, ci);  /* call it */\n', '    wl_execute(L, ci);  /* call it */\n'],
			['      luaV_execute(L, ci);  /* execute down to higher C \'boundary\' */\n', '      if (!wl_resume(L, ci))\n        luaV_execute(L, L->ci);  /* execute down to higher C \'boundary\' */\n'],
		],
	},
	{
		file: 'lbaselib.c',
		why: 'names next and the ipairs iterator, for lvm.c to step them without a call, and the functions csrc/baseline.c does without one',
		replacements: [
			['static int luaB_type (lua_State *L) {', '#define luaB_type wl_type\nint wl_type (lua_State *L) {'],
			['static int luaB_tostring (lua_State *L) {', '#define luaB_tostring wl_tostring\nint wl_tostring (lua_State *L) {'],
			['static int luaB_setmetatable (lua_State *L) {', '#define luaB_setmetatable wl_setmetatable\nint wl_setmetatable (lua_State *L) {'],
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
					'int wl_int2str (char *buff, lua_Integer i);',
					'',
					'/* wl_join when the result is a short string, in one pass */',
					'static int wl_joinshort (lua_State *L, int total) {',
					'  char buff[LUAI_MAXSHORTLEN + LUA_N2SBUFFSZ];',
					'  size_t tl = 0;',
					'  StkId first = L->top.p - total;',
					'  int i;',
					'  for (i = 0; i < total; i++) {',
					'    const TValue *o = s2v(first + i);',
					'    if (ttisshrstring(o)) {',
					'      size_t l = tsslen(tsvalue(o));',
					'      if (tl + l > LUAI_MAXSHORTLEN)',
					'        return 0;',
					'      memcpy(buff + tl, getshrstr(tsvalue(o)), l);',
					'      tl += l;',
					'    }',
					'    else if (ttisinteger(o))',
					'      tl += cast_uint(wl_int2str(buff + tl, ivalue(o)));',
					'    else if (ttisfloat(o))',
					'      tl += luaO_tostringbuff(o, buff + tl);',
					'    else',
					'      return 0;',
					'    if (tl > LUAI_MAXSHORTLEN)',
					'      return 0;',
					'  }',
					'  setsvalue2s(L, first, luaS_newlstr(L, buff, tl));',
					'  L->top.p = first + 1;',
					'  return 1;',
					'}',
					'',
					'/*',
					'** Joins strings and numbers, writing the numbers with the rest rather than',
					'** interning each as a string first. Returns 0 for anything else.',
					'*/',
					'int wl_join (lua_State *L, int total) {',
					'  char numbers[4][LUA_N2SBUFFSZ];',
					'  const char *from[12];',
					'  size_t lens[12];',
					'  size_t tl = 0;',
					'  StkId first = L->top.p - total;',
					'  TString *ts;',
					'  char *out;',
					'  int i;',
					'  int count = 0;',
					'  if (wl_joinshort(L, total))',
					'    return 1;',
					'  if (total > 12)',
					'    return 0;',
					'  for (i = 0; i < total; i++) {',
					'    const TValue *o = s2v(first + i);',
					'    if (ttisstring(o)) {',
					'      from[i] = getstr(tsvalue(o));',
					'      lens[i] = tsslen(tsvalue(o));',
					'    }',
					'    else if (ttisnumber(o) && count < 4) {',
					'      from[i] = numbers[count];',
					'      lens[i] = luaO_tostringbuff(o, numbers[count++]);',
					'    }',
					'    else',
					'      return 0;',
					'    if (lens[i] == 0 ||  /* the result may be the other value itself */',
					'        l_unlikely(lens[i] >= MAX_SIZE - sizeof(TString) - tl))',
					'      return 0;',
					'    tl += lens[i];',
					'  }',
					'  ts = luaS_createlngstrobj(L, tl);',
					'  out = getlngstr(ts);',
					'  for (i = 0; i < total; i++) {',
					'    memcpy(out, from[i], lens[i]);',
					'    out += lens[i];',
					'  }',
					'  setsvalue2s(L, first, ts);',
					'  L->top.p = first + 1;',
					'  return 1;',
					'}',
					'',
					'void luaV_concat (lua_State *L, int total) {',
					'  if (total == 1 || wl_join(L, total))',
					'    return;  /* "all" values already concatenated */',
					'  do {',
					'    StkId top = L->top.p;',
					'    int n = 2;  /* number of elements handled in this pass (at least 2) */',
					'    if (',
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
		why: 'runs functions compiled ahead of time to wasm (csrc/baseline.c) from where the interpreter is, at a function\'s start and where each loop starts over; and exports the steps of for loops and closures they use',
		replacements: [
			[
				'        t = luaH_new(L);  /* memory allocation */\n        sethvalue2s(L, ra, t);\n        if (b != 0 || c != 0)\n          luaH_resize(L, t, c, b);  /* idem */\n',
				'        t = wl_newtable(L, ra, pc, c, b);  /* memory allocation */\n        lua_assert(t == hvalue(s2v(ra))); UNUSED(t);\n',
			],
			[
				'#include "lvm.h"\n',
				[
					'#include "lvm.h"',
					'',
					'int wl_base_run (lua_State *L, CallInfo *ci);',
					'Table *wl_newtable (lua_State *L, StkId ra, const Instruction *pc, unsigned array, unsigned hash);',
					'',
					'/* runs the function\'s compiled code from pc, if it has some, going on where that leaves off */',
					'#define wl_baseenter() \\',
					// trap is off for a vararg function whose call hook is still to run
					'  if (cl->p->wl_code != 0 && !trap && !L->hookmask) { \\',
					'    savepc(ci); \\',
					'    int wl_r = wl_base_run(L, ci); \\',
					'    if (wl_r == 1) return;  /* yielded */ \\',
					'    if (wl_r == 2) { ci = L->ci; goto startfunc; }  /* called a Lua function */ \\',
					'    if (wl_r == 3) { updatetrap(ci); goto ret; }  /* returned */ \\',
					'    pc = ci->u.l.savedpc; updatebase(ci); updatetrap(ci); }',
					'',
				].join('\n'),
			],
			['  base = ci->func.p + 1;\n  /* main loop of interpreter */\n', '  base = ci->func.p + 1;\n  if (pc == cl->p->code)\n    wl_baseenter();\n  /* main loop of interpreter */\n'],
			['        updatetrap(ci);  /* allows a signal to break the loop */\n', '        updatetrap(ci);  /* allows a signal to break the loop */\n        wl_baseenter();\n'],
			['      vmcase(OP_TFORCALL) {\n', '      vmcase(OP_TFORCALL) {\n        if (cl->p->wl_code != 0) {\n          const Instruction *here = --pc;\n          wl_baseenter();\n          if (pc != here) {\n            vmbreak;\n          }\n          pc++;\n        }\n'],
			['      vmcase(OP_JMP) {\n        dojump(ci, i, 0);\n        vmbreak;', '      vmcase(OP_JMP) {\n        dojump(ci, i, 0);\n        if (GETARG_sJ(i) < 0)\n          wl_baseenter();\n        vmbreak;'],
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
		file: 'lmathlib.c',
		why: 'names the functions csrc/baseline.c does without a call',
		replacements: [
			['static int math_floor (lua_State *L) {', '#define math_floor wl_floor\nint wl_floor (lua_State *L) {'],
			['static int math_ceil (lua_State *L) {', '#define math_ceil wl_ceil\nint wl_ceil (lua_State *L) {'],
			['static int math_abs (lua_State *L) {', '#define math_abs wl_abs\nint wl_abs (lua_State *L) {'],
			['static int math_sqrt (lua_State *L) {', '#define math_sqrt wl_sqrt\nint wl_sqrt (lua_State *L) {'],
			['static int math_max (lua_State *L) {', '#define math_max wl_max\nint wl_max (lua_State *L) {'],
			['static int math_min (lua_State *L) {', '#define math_min wl_min\nint wl_min (lua_State *L) {'],
		],
	},
	{
		file: 'llimits.h',
		why: 'takes x ^ 0.5 as a square root, which is exact to the last bit and several times faster, with the results pow has for -0.0 and -math.huge',
		fixes: true,
		replacements: [
			['  ((void)L, (b == 2) ? (a)*(a) : l_mathop(pow)(a,b))', '  ((void)L, (b == 2) ? (a)*(a) : \\\n   (b == 0.5 && (a) >= 0) ? __builtin_sqrt((a) + 0.0) : l_mathop(pow)(a,b))'],
		],
	},
	{
		file: 'ltable.c',
		why: 'has next go on from the node it returned last when that has the key it\'s given, as in a pairs loop, without looking the key up',
		replacements: [
			['static unsigned findindex (lua_State *L, Table *t, TValue *key,\n', 'static unsigned int wl_lastnode;\n\nstatic unsigned findindex (lua_State *L, Table *t, TValue *key,\n'],
			[
				'  else {\n    const TValue *n = getgeneric(t, key, 1);\n',
				'  else if (wl_lastnode < sizenode(t) && keytt(gnode(t, wl_lastnode)) == rawtt(key) &&\n           keyival(gnode(t, wl_lastnode)) == val_(key).i)\n    return (wl_lastnode + 1) + asize;\n  else {\n    const TValue *n = getgeneric(t, key, 1);\n',
			],
			['      getnodekey(L, s2v(key), n);\n      setobj2s(L, key + 1, gval(n));\n', '      wl_lastnode = i;\n      getnodekey(L, s2v(key), n);\n      setobj2s(L, key + 1, gval(n));\n'],
		],
	},
	{
		file: 'ltable.c',
		why: 'makes the tables of constructors at their full size, with their fields laid out once for all of them (csrc/constructor.h)',
		replacements: [
			['#include "lmem.h"\n', '#include "lmem.h"\n#include "lopcodes.h"\n'],
			['#if defined(LUA_DEBUG)\n\n/* export this function for the test library */', '#include "constructor.h"\n\n#if defined(LUA_DEBUG)\n\n/* export this function for the test library */'],
			[
				'  else if (checknoTM(t->metatable, TM_NEWINDEX)) {  /* no metamethod? */\n    if (ttisnil(val))  /* new value is nil? */\n      return HOK;  /* done (value is already nil/absent) */\n    if (isabstkey(slot) &&  /* key is absent? */\n       !(isblack(t) && iswhite(key))) {',
				'  else if (checknoTM(t->metatable, TM_NEWINDEX)) {  /* no metamethod? */\n    if (ttisnil(val))  /* new value is nil? */\n      return HOK;  /* done (value is already nil/absent) */\n    if (!isabstkey(slot)) {  /* the key has a node, as in a new table from a template? */\n      setobj(((lua_State*)NULL), cast(TValue*, slot), val);\n      invalidateTMcache(t);\n      return HOK;\n    }\n    if (!(isblack(t) && iswhite(key))) {',
			],
		],
	},
	{
		file: 'ldebug.c',
		why: 'gives a function whose variable debug.setlocal changes to the interpreter, as compiled code (csrc/baseline.c) may have the old value in a wasm local',
		replacements: [
			['    setobjs2s(L, pos, L->top.p - 1);\n', '    setobjs2s(L, pos, L->top.p - 1);\n    if (isLua(ar->i_ci))\n      ar->i_ci->u.l.trap = 1;\n'],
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
		why: 'sorts arrays of only integers, only floats or only strings, without a comparison function, as C values (csrc/sort.c), and gets to the table and the comparison function more directly for the rest',
		replacements: [
			[
				'static void set2 (lua_State *L, IdxT i, IdxT j) {\n',
				'void wl_sortget (lua_State *L, lua_Integer i);\nvoid wl_sortset (lua_State *L, lua_Integer i);\nint wl_sortless (lua_State *L, int a, int b);\n#undef geti\n#undef seti\n#define geti(L,t,i)	wl_sortget(L, l_castU2S(i))\n#define seti(L,t,i)	wl_sortset(L, l_castU2S(i))\n\nstatic void set2 (lua_State *L, IdxT i, IdxT j) {\n',
			],
			[
				'  else {  /* function */\n    int res;\n    lua_pushvalue(L, 2);    /* push function */\n    lua_pushvalue(L, a-1);  /* -1 to compensate function */\n    lua_pushvalue(L, b-2);  /* -2 to compensate function and \'a\' */\n    lua_call(L, 2, 1);      /* call function */\n    res = lua_toboolean(L, -1);  /* get result */\n    lua_pop(L, 1);          /* pop result */\n    return res;\n  }\n',
				'  else\n    return wl_sortless(L, a, b);\n',
			],
			['static int tinsert (lua_State *L) {', '#define tinsert wl_tinsert\nint wl_tinsert (lua_State *L) {'],
			['static int tremove (lua_State *L) {', '#define tremove wl_tremove\nint wl_tremove (lua_State *L) {'],
			['static int sort (lua_State *L) {\n', 'int wl_sortplain (lua_State *L, lua_Integer count);\n\nstatic int sort (lua_State *L) {\n'],
			[
				'    lua_settop(L, 2);  /* make sure there are two arguments */\n    auxsort(',
				'    lua_settop(L, 2);  /* make sure there are two arguments */\n    if (lua_isnil(L, 2) && wl_sortplain(L, n))\n      return 0;\n    auxsort(',
			],
		],
	},
	{
		file: 'lgc.c',
		why: 'lets a small heap grow by a fixed amount before collecting it, as half of almost nothing is used up at once',
		replacements: [
			['  luaE_setdebt(g, applygcparam(g, MINORMUL, g->GCmajorminor));\n', '  l_mem debt = applygcparam(g, MINORMUL, g->GCmajorminor);\n  luaE_setdebt(g, debt > WL_MINDEBT ? debt : WL_MINDEBT);\n'],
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
		file: 'lgc.c',
		why: 'drops what a __gc metamethod left half converted for the host when it failed, as it can run partway through another conversion',
		replacements: [
			['static void GCTM (lua_State *L) {\n', 'typedef struct wl_Mark { size_t encoded; size_t functions; int height; } wl_Mark;\nwl_Mark wl_mark (void);\nvoid wl_restore (wl_Mark mark);\n\nstatic void GCTM (lua_State *L) {\n'],
			['    lu_byte oldgcstp  = g->gcstp;\n', '    lu_byte oldgcstp  = g->gcstp;\n    wl_Mark wl_before = wl_mark();\n'],
			['    g->gcstp = oldgcstp;  /* restore state */\n', '    g->gcstp = oldgcstp;  /* restore state */\n    wl_restore(wl_before);\n'],
		],
	},
	{
		file: 'lgc.c',
		why: 'runs __gc metamethods as code that is running, even on a suspended coroutine (one the host is handing values to), whose status would tell the interpreter that each C function they call had yielded',
		replacements: [
			['    TStatus status;\n    lu_byte oldah', '    TStatus status;\n    TStatus wl_status = L->status;\n    lu_byte oldah'],
			['    L->allowhook = 0;  /* stop debug hooks during GC metamethod */\n', '    L->allowhook = 0;  /* stop debug hooks during GC metamethod */\n    L->status = LUA_OK;\n'],
			['    L->allowhook = oldah;  /* restore hooks */\n', '    L->allowhook = oldah;  /* restore hooks */\n    L->status = wl_status;\n'],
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
			['  volatile l_signalT hookmask;\n', '  volatile l_signalT hookmask;\n  int wl_depth;  /* compiled functions running inside each other, each using the wasm stack */\n'],
		],
	},
	{
		file: 'ldo.c',
		why: 'restores how deep compiled functions have called each other (csrc/baseline.c) when an error or a yield unwinds them',
		replacements: [
			['TStatus luaD_rawrunprotected (lua_State *L, Pfunc f, void *ud) {\n', 'TStatus luaD_rawrunprotected (lua_State *L, Pfunc f, void *ud) {\n  int wl_olddepth = L->wl_depth;\n'],
			['  L->nCcalls = oldnCcalls;\n  return lj.status;', '  L->nCcalls = oldnCcalls;\n  L->wl_depth = wl_olddepth;\n  return lj.status;'],
		],
	},
	{
		file: 'ldo.c',
		why: 'keeps track of the running coroutine, for a call from the host to count its C calls with those it is nested in (csrc/bridge.c)',
		replacements: [
			['#include "lzio.h"\n', '#include "lzio.h"\n\nextern lua_State *wl_running;\n'],
			['  status = luaD_rawrunprotected(L, resume, &nargs);\n', '  lua_State *wl_outer = wl_running;\n  wl_running = L;\n  status = luaD_rawrunprotected(L, resume, &nargs);\n'],
			['  status = precover(L, status);\n', '  status = precover(L, status);\n  wl_running = wl_outer;\n'],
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
				'  L->nCcalls++;\n  L->wl_depth = (from) ? from->wl_depth : 0;\n  L->wl_resumecalls = L->nCcalls;\n  luai_userstateresume(L, nargs);\n',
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
				'#include "lzio.h"\n\nint wl_aot_precall (lua_State *L, StkId func, int wanted);\nint wl_aot_pretailcall (lua_State *L, StkId func);\n',
			],
			[
				'      Proto *p = clLvalue(s2v(func))->p;\n      int fsize = p->maxstacksize;  /* frame size */\n',
				'      Proto *p = clLvalue(s2v(func))->p;\n      int fsize = p->maxstacksize;  /* frame size */\n      if (p->wl_kernel != 0) {\n        int n = wl_aot_pretailcall(L, func);\n        if (n >= 0)\n          return n;\n      }\n',
			],
			[
				'      Proto *p = clLvalue(s2v(func))->p;\n      int narg = cast_int(L->top.p - func) - 1;  /* number of real arguments */\n',
				'      Proto *p = clLvalue(s2v(func))->p;\n      if (p->wl_kernel != 0 &&\n          wl_aot_precall(L, func, get_nresults(status)))\n        return NULL;\n      int narg = cast_int(L->top.p - func) - 1;  /* number of real arguments */\n',
			],
		],
	},
];

/**
 * Copies the Lua sources into dir with the patches applied: all the files, not only those patched, so a patched header is the one every source
 * includes (a header includes its neighbours before anything on the include path).
 */
function patchLua(luaDir: string, dir: string, patches: Patch[]): void {
	fs.rmSync(dir, { recursive: true, force: true });
	fs.cpSync(luaDir, dir, { recursive: true });
	for (const { file, why, replacements } of patches) {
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

function clangIn(sdk: string): string {
	return path.join(sdk, 'bin', process.platform === 'win32' ? 'clang.exe' : 'clang');
}

// Builds .cache/lua-reference.wasm, the lua command for WASI, unless this script built it already, and fetches Lua's tests
async function reference(): Promise<void> {
	const config = path.join(root, 'test', 'fuzz', 'reference.h');
	const file = path.join(cacheDir, 'lua-reference.wasm');
	const stampFile = path.join(cacheDir, 'lua-reference.txt');
	const stamp = createHash('sha256').update(fs.readFileSync(import.meta.filename)).update(fs.readFileSync(config))
		.digest('hex');
	await fetchArchive(LUA_TESTS.url, LUA_TESTS.sha256, path.join(cacheDir, 'lua-tests'));
	if (fs.existsSync(file) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp) {
		return;
	}
	const [luaDir, sdk] = await Promise.all([luaSources(), wasiSdk()]);
	const dir = path.join(cacheDir, 'lua-reference');
	patchLua(luaDir, dir, PATCHES.filter(patch => patch.fixes));
	console.log(`Compiling Lua ${LUA.version} unpatched, to compare with`);
	const args = [
		'--target=wasm32-wasip1',
		`--sysroot=${path.join(sdk, 'share', 'wasi-sysroot')}`,
		'-std=c17',
		'-O2',
		'-mllvm',
		'-wasm-enable-sjlj',
		'-D_WASI_EMULATED_SIGNAL',
		'-D_WASI_EMULATED_PROCESS_CLOCKS',
		'-include',
		config,
	];
	const sources = fs.readdirSync(dir).filter(name => name.endsWith('.c') && name !== 'luac.c');
	const objects = await Promise.all(sources.map(async (name) => {
		const object = path.join(dir, name.replace(/c$/, 'o'));
		await run(clangIn(sdk), [...args, '-c', path.join(dir, name), '-o', object]);
		return object;
	}));
	const libraries = ['-lsetjmp', '-lwasi-emulated-signal', '-lwasi-emulated-process-clocks'];
	await run(clangIn(sdk), [...args.slice(0, 2), '-Wl,-z,stack-size=1048576', ...objects, ...libraries, '-o', file]);
	fs.writeFileSync(stampFile, stamp);
	console.log(`Wrote ${path.relative(root, file)}`);
}

async function main(): Promise<void> {
	const [luaDir, sdk] = await Promise.all([luaSources(), wasiSdk()]);
	const clang = clangIn(sdk);

	const patchedDir = path.join(cacheDir, 'lua-patched');
	patchLua(luaDir, patchedDir, PATCHES);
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
		`-I${path.join(root, 'csrc')}`,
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

if (flags.reference) {
	await reference();
} else {
	await main();
}
