# How it works

```
src/*.lua --workers-lua build--> build/worker.js --wrangler--> Worker
                                   ├─ build/snapshot.bin        (the VM with your modules loaded, recorded at build time)
                                   ├─ build/kernels.wasm        (numeric functions compiled ahead of time, if any)
                                   ├─ build/lua-core.wasm       (the runtime with your other functions compiled in, if any)
                                   ├─ workers-lua/runtime       (the JavaScript host)
                                   └─ workers-lua/lua-core.wasm (Lua 5.5 + the bridge, prebuilt)
```

## lua.wasm

lua.wasm is PUC Lua 5.5.1 and a small C bridge (`csrc/bridge.c`), compiled with [wasi-sdk](https://github.com/WebAssembly/wasi-sdk). It ships prebuilt in the npm package, so you never compile C.

Lua's errors use `setjmp`/`longjmp`, which wasm implements with its exception handling.

## The runtime

The runtime (`src/runtime/`) starts the VM on the first request and passes values between Lua and JavaScript:

- JavaScript objects stay in JavaScript and Lua holds references to them, so a binding, a `Request` or a stream crosses for free.
- Lua strings, numbers, booleans and tables are converted.
- Lua functions passed to JavaScript become callable JavaScript functions.

Most crossings take one wasm call. Results come back in a scratch buffer rather than through a stack, and a table or a JavaScript array is encoded whole, in either direction.

## Waiting on promises

Each call from JavaScript into Lua runs on its own coroutine. When Lua calls a JavaScript function that returns a promise, the coroutine yields the promise to the runtime. The runtime resumes the coroutine with the result once the promise settles.

Other requests run while one waits, as in a JavaScript Worker. No JSPI or Asyncify is involved, and a yield returns through the interpreter rather than unwinding it with an exception.

## The build

`workers-lua build` collects `src/**/*.lua`. `src/foo/bar.lua` is `require('foo.bar')`, and `src/foo/init.lua` is `require('foo')`.

Every module is compiled to bytecode in the same VM the Worker runs, so a syntax error fails the build. Your modules keep their line information for error messages.

The build then loads your main module to find what it exports, and writes `build/worker.js` with a JavaScript export for each handler, class and RPC method (see [Exports](handlers.md#exports)). `build/worker.d.ts` holds their types, for [importing it from TypeScript](handlers.md#using-it-from-javascript).

If your sources require [npm packages](js-values.md#npm-packages), it also writes `build/packages.js`, which imports each one for wrangler to bundle.

## Snapshots

Most of a cold start is V8 compiling the wasm that booting runs: libc, the standard library, loading modules. So the build boots the VM itself. It loads the modules, without running your main module, and saves the result as `build/snapshot.bin`. That file holds the memory that changed and a log of the JavaScript calls Lua made along the way.

The Worker copies that memory in and replays the calls against its own globals, which rebuilds the JavaScript values Lua holds. Then it runs your main module.

- If a replayed call answers differently from the recording, the Worker fails with a `SnapshotMismatchError` rather than run on a heap that doesn't match.
- `math.random` is seeded afresh in each isolate.
- The snapshot holds the seed for Lua's string hashes. The build picks a random one, so requests can't be made to collide in your tables, and keeps it in `build/hash-seed`, so rebuilding unchanged sources gives the same snapshot.
- `--no-snapshot` ships the modules' bytecode instead, for an 18 KB smaller upload and a slower first request.

## lua-core.wasm

lua-core.wasm is lua.wasm without Lua's compiler. The Worker only loads bytecode, so leaving the compiler out saves 13 KB gzipped.

The build picks it unless your sources mention `load`, `loadfile` or `dofile`. If your code reaches them some other way, such as `_ENV['lo' .. 'ad']`, pass `--compiler`. Without the compiler, loading source fails with a message saying so, and loading bytecode still works.

## Compiling ahead of time

The build compiles two kinds of Lua function to WebAssembly. `--no-aot` turns both off.

### Numeric functions

A function compiles fully when it only does arithmetic, comparisons, numeric `for` loops and calls to other such functions (held in locals that are never reassigned). For example:

```lua
local function fib(n)
	if n < 2 then
		return n
	end
	return fib(n - 1) + fib(n - 2)
end
```

These go in `build/kernels.wasm`, specialized for integer and float arguments. Called with numbers, they run at the speed of compiled code. Called with anything else, or when they'd raise an error or recurse very deep, the interpreter runs the call instead, so the results and errors are Lua's. A function whose compiled version keeps turning calls down goes on as the code below.

`workers-lua build` lists the functions it compiled.

### Everything else

The other functions in your modules compile too, except long ones without a loop, which would add more to the upload than they'd save. workers-lua's own library doesn't compile this way, and neither does a module's top level, which runs once.

These are linked into a copy of the runtime in `build/`, which `worker.js` imports in place of the prebuilt one. Being in the same wasm module makes their calls into the runtime several times cheaper than calls between modules.

Each instruction runs its common case in compiled code:

- arithmetic and comparisons on numbers
- fields and array slots that exist
- `#` of a string
- `==` between strings, and between a table and itself
- numeric loops, and `pairs` and `ipairs` loops
- methods found through a metatable's `__index` table
- calls to other compiled functions, and to C functions
- `type`, `setmetatable`, `table.insert` at the end of an array, `string.byte` of one character, and the common `math` functions, without a call

Short functions also compile in place of calls to them, when the build can tell which function a call most likely reaches and the function makes no calls that need the runtime, such as `gsub`. So do short functions with a loop that are passed another function, like a `map` or `each`, along with the function they're passed. The compiled code checks that it has the function it expected, and makes an ordinary call if not, so replacing a function or method while the program runs still works. Error stacks and `debug` show such calls as usual.

Other cases, such as a key a table lacks, call the runtime from compiled code. The rest, such as an arithmetic metamethod or an error, goes to the interpreter from that instruction, and the function goes back to compiled code at its next loop. So here too, the results and errors are Lua's.

How much faster that is than interpreting depends on what the code does:

- Loops over arrays and fields run about three to four times as fast.
- Code that mostly calls functions and methods runs five to six times as fast.
- Code that spends its time in the library or making strings, like `/strings` in the [benchmarks](performance.md), gains up to 50%.

## Patches to Lua

The wasm build patches Lua for speed (`PATCHES` in `scripts/build-wasm.ts`):

- Generic `for` loops over `pairs` and `ipairs` skip the call to the iterator.
- Integers turn into strings without `printf`.
- `..` with a number, and `table.concat` of strings, each build their result in one pass.
- `table.sort` without a comparison function sorts arrays of only integers, floats or strings directly.
- Table constructors with named fields, like `{ x = 1, y = 2 }`, lay their fields out once and copy that for each table after (`csrc/constructor.h`).
- A coroutine that yields in a loop goes on in the loop's compiled code, without starting the interpreter.
- Patterns look characters up in bitmaps (`csrc/pattern.h`), and skip to where their first item can match.
- Collected JavaScript values are released without a protected call.
- `next` goes on from the key it returned last without looking it up.
- A small heap grows by 2 MiB before it's collected. Each JavaScript value Lua holds counts as 8 KiB of that, so finished requests aren't kept for long.

None of these change what Lua code sees, except that `next`'s invalid key error gains the loop's position.

One more patch is for errors rather than speed: `string.dump(f, 2)` keeps line numbers but not local names. The build uses it for the workers-lua library, so the library's frames in error stacks have line numbers, for 1.8 KiB.

And one fixes a bug Lua has where memory addresses are 32 bits, as they are in WebAssembly: a string position past 2^32, as in `s:sub(1 << 53)`, wrapped round to one inside the string or just before it.

## Testing against Lua

The tests hold the patched interpreter and the compiled code to what Lua does:

- Lua's own test suite passes, interpreted and compiled. Two of its checks don't apply: that code outside a coroutine can't yield, as a Worker's code always runs on one, and that `os.setlocale` rejects names it doesn't know.
- Random programs and standard library calls give the same results as an unpatched build of Lua, also with the garbage collector running at every allocation.
- Random values pass between Lua and JavaScript and back, while getters, proxies, `__gc` and `__tojs` call across in the middle.

These run for a few seconds with the other tests, and for an hour every night.

## libc

libc is trimmed for Workers. wasi-libc's allocator, printf, number parsing, time and stdio are replaced with smaller versions (`csrc/`, mostly adapted from musl).

- There are no files, and the time zone is UTC.
- `math.sin`, `cos`, `tan`, `asin`, `acos` and `atan` come from JavaScript's `Math`, so they can differ from C's in the last bit.

## Module state

Module state lives as long as the isolate, as it does in a JavaScript Worker. A top-level `local cache = {}` is shared by every request the isolate serves.

Your main module's top level runs in the Worker on its first request, with or without a snapshot.

## Why not LuaJIT?

LuaJIT can't run on WebAssembly. Its interpreter is hand-written assembly for each CPU architecture, and its JIT compiler emits native machine code at runtime, which wasm (and Workers) don't allow.

PUC Lua is portable C, and as an interpreter compiled to wasm it runs close to its native speed.
