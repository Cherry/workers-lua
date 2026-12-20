/*
** Stands in for Lua's compiler in lua-core.wasm, which Workers whose Lua the build compiles to bytecode use: it leaves
** out about 30 KB of wasm the Worker never runs. Loading source raises this error instead.
*/
#include "lua.h"
#include "lauxlib.h"
#include "lparser.h"

LClosure *luaY_parser(lua_State *L, ZIO *z, Table *anchor, Mbuffer *buff, Dyndata *dyd, const char *name, int firstchar) {
	(void)z;
	(void)anchor;
	(void)buff;
	(void)dyd;
	(void)firstchar;
	luaL_error(L, "%s: this Worker doesn't include Lua's compiler, since its code doesn't call load; build it with --compiler to load source", name);
	return NULL;
}
