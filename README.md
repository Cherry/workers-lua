# workers-lua

Write Cloudflare Workers in Lua.

workers-lua runs [Lua 5.5](https://www.lua.org) on Cloudflare Workers, compiled to WebAssembly, with a bridge that gives Lua the whole Workers API: `fetch`, KV, D1, R2, Durable Objects, Queues, Workflows, RPC, WebSockets, `crypto`, `caches` and anything else on `env` or the global scope. Asynchronous calls read as ordinary calls, because Lua waits on JavaScript promises with coroutines.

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

`workers-lua init` writes a `wrangler.jsonc` that builds with workers-lua, a `src/main.lua`, a test in `test/main.test.lua` and a `.luarc.json` for types. `wrangler dev` rebuilds as `src/` changes, and `wrangler deploy` builds before it uploads.

## Documentation

The docs are in [docs/](docs).

- [Getting started](docs/getting-started.md), with a list of [examples](examples)
- [Handlers and exports](docs/handlers.md): fetch and the other handlers, Durable Objects, RPC, entrypoints and Workflows
- [Types](docs/types.md) for the Lua language server
- [Testing](docs/testing.md) with `*.test.lua`, the Workers Vitest integration or a test server (`createTestHarness` or `@cloudflare/test-server`)
- [JavaScript values](docs/js-values.md), [the worker module](docs/worker-module.md), [the router](docs/router.md) and [errors](docs/errors.md)
- [How it works](docs/how-it-works.md), [performance](docs/performance.md) and [limitations](docs/limitations.md)

## Performance

Benchmarked in workerd against the same Worker in Rust ([workers-rs](https://github.com/cloudflare/workers-rs)), C ([cgull](https://github.com/matthewp/cgull)) and JavaScript, typical requests (routing, JSON, bodies and KV) run faster in Lua than in Rust or C, and 5 to 25% slower than in JavaScript. Numeric functions compile ahead of time to WebAssembly and run as fast as Rust. The upload is the largest of the four, at 150 KiB gzipped. See [docs/performance.md](docs/performance.md) for the numbers.

## Development

```sh
npm install
node --run build:wasm   # downloads Lua and wasi-sdk (checked against pinned SHA-256 digests) into .cache, and builds wasm/lua.wasm
node --run test         # lint (ESLint, StyLua and a Lua linter; clang-format, strict warnings and clang-tidy on csrc/), type checks (TypeScript, and LuaLS on types/ and the examples), and tests in Node, workerd and wrangler
node --run test:package # installs the packed package into a new project, then runs init, test and a dry-run deploy
node bench/vm.ts        # times lua.wasm in Node: compiling, the first request, CPU-bound Lua and request overhead
```

`scripts/build-wasm.ts` pins Lua 5.5.1 and wasi-sdk 35. Set `WASI_SDK_PATH` to use a local wasi-sdk, or pass `--debug` for an unoptimized build with debug info. `--opt` and `--cold-opt` set the optimization levels of the hot and the other sources, `--out` writes elsewhere, and `--names` keeps function names for size profiles.

## License

MIT. lua.wasm includes Lua and wasi-libc; see [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
