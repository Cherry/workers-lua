/* What WASI lacks, for building Lua as it's released: running commands and temporary files, which fail */
#include <stdio.h>
#include <stdlib.h>

#define l_system(cmd) ((cmd) == NULL ? 0 : -1)
#define LUA_TMPNAMBUFSIZE 32
#define lua_tmpnam(b, e) ((void)(b), (e) = 1)
#define tmpfile() NULL
