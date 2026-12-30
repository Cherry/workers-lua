# workers-lua

Write Cloudflare Workers in Lua.

workers-lua runs [Lua 5.5](https://www.lua.org) on Cloudflare Workers, compiled to WebAssembly. A bridge gives Lua the whole Workers API: `fetch`, KV, D1, R2, Durable Objects, Queues, Workflows, RPC, WebSockets, `crypto`, `caches` and anything else on `env` or the global scope.

There's no `await`. Lua waits on JavaScript promises with coroutines, so asynchronous calls read as ordinary calls.

It is in the spirit of [workers-rs](https://github.com/cloudflare/workers-rs) (Rust) and [cgull](https://github.com/matthewp/cgull) (C).

```lua
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

router:get('/hello/:name', function(_, route)
	return Response.json({ greeting = 'Hello, ' .. route.params.name .. '!' })
end)

router:get('/visits', function(_, route)
	local kv = route.env.VISITS
	local count = tonumber(kv:get('count') or '0') + 1 -- KV's promise is waited on for you
	kv:put('count', tostring(count))
	return Response.text('Visit number ' .. count)
end)

return router
```

## Quick start

```sh
mkdir my-worker && cd my-worker
npm init -y
npm install --save-dev workers-lua wrangler
npx workers-lua init
npx wrangler dev
```

`workers-lua init` writes:

- `wrangler.jsonc`, set up to build with workers-lua
- `src/main.lua`, your Worker
- `test/main.test.lua`, a test
- `.luarc.json`, for types in your editor
- `.gitignore`

`wrangler dev` rebuilds as `src/` changes, and `wrangler deploy` builds before it uploads. For the `cf` CLI (`cloudflare.config.ts`), use `npx workers-lua init --cf` and either `workers-lua/vite` with `@cloudflare/vite-plugin` or `workers-lua build --watch`.

## Documentation

The docs are at [workers-lua.jross.dev](https://workers-lua.jross.dev/docs), built from the Markdown in [docs/](docs):

- [Getting started](https://workers-lua.jross.dev/docs/getting-started)
- [Examples](https://workers-lua.jross.dev/examples), each a whole Worker from [examples/](examples)
- [Handlers and exports](https://workers-lua.jross.dev/docs/handlers): fetch and the other handlers, Durable Objects, RPC, entrypoints and Workflows
- [Bindings](https://workers-lua.jross.dev/docs/bindings): KV, D1, R2, Durable Objects, Queues and service bindings from Lua
- [Types](https://workers-lua.jross.dev/docs/types) for the Lua language server
- [Testing](https://workers-lua.jross.dev/docs/testing) with `*.test.lua`, the Workers Vitest integration or a test server (`createTestHarness` or `@cloudflare/test-server`)
- [JavaScript values and npm packages](https://workers-lua.jross.dev/docs/js-values), [the worker module](https://workers-lua.jross.dev/docs/worker-module), [the router](https://workers-lua.jross.dev/docs/router) and [errors](https://workers-lua.jross.dev/docs/errors)
- [How it works](https://workers-lua.jross.dev/docs/how-it-works), [performance](https://workers-lua.jross.dev/docs/performance) and [limitations](https://workers-lua.jross.dev/docs/limitations)

## Performance

Benchmarked in workerd against the same Worker in Rust ([workers-rs](https://github.com/cloudflare/workers-rs)), C ([cgull](https://github.com/matthewp/cgull)), Go ([workers-go](https://github.com/syumai/workers-go)) and JavaScript:

- Typical requests (routing, JSON and bodies) run faster in Lua than in Rust or C, and about 15 to 20% slower than in JavaScript. KV reads are closer, with Lua just ahead of Rust and C.
- The same requests take about 7 times as long in Go built with TinyGo, and over 20 times with standard Go, as workers-go starts a new Go runtime for each request.
- Numeric functions compile ahead of time to WebAssembly and run as fast as Rust.
- The upload is 162 KiB gzipped: about twice Rust's, and under a third of TinyGo's.

[Performance](https://workers-lua.jross.dev/docs/performance) has the numbers.

## Development

```sh
npm install
node --run build:wasm
node --run test
```

| Command | What it does |
| --- | --- |
| `node --run build:wasm` | downloads Lua and wasi-sdk into `.cache`, checked against pinned SHA-256 digests, and builds `wasm/lua.wasm` |
| `node --run test` | lints, checks types and runs the tests |
| `node --run fuzz` | runs the fuzz tests for a minute each from a random seed: `-- --seconds 600` for longer, `-- --seed 1234 --seconds 0` for a seed a failure named |
| `node --run test:package` | installs the packed package into a new project, then runs `init`, `test` and a dry-run deploy |
| `node bench/vm.ts` | times lua.wasm in Node: compiling, the first request, CPU-bound Lua and request overhead |

`node --run test` covers:

- lint: ESLint, StyLua and a Lua linter, plus clang-format, strict warnings and clang-tidy on `csrc/`
- type checks: TypeScript, and LuaLS on `types/` and the examples
- tests in Node, workerd and wrangler
- Lua's own test suite, interpreted and compiled ahead of time
- a few seeds of each fuzz test: random programs and library calls compared with Lua as it's released, and random values passed between Lua and JavaScript

### Building lua.wasm

`scripts/build-wasm.ts` pins Lua 5.5.1 and wasi-sdk 35. Set `WASI_SDK_PATH` to use a local wasi-sdk. Its flags:

| Flag | What it does |
| --- | --- |
| `--debug` | an unoptimized build with debug info |
| `--opt`, `--cold-opt` | the optimization levels of the hot sources and of the rest (`O2` and `Oz` by default) |
| `--out` | writes somewhere other than `wasm/lua.wasm` |
| `--names` | keeps function names, for size profiles |
| `--reference` | builds Lua as it's released instead, and fetches Lua's test suite, for the tests to compare with (`node --run build:reference`) |

## License

MIT. lua.wasm includes Lua and wasi-libc; see [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
