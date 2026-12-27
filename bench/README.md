# Benchmarks

The same Worker written five ways, to compare workers-lua with [workers-rs](https://github.com/cloudflare/workers-rs), [cgull](https://github.com/matthewp/cgull) and [workers-go](https://github.com/syumai/workers-go), and with plain JavaScript as a baseline. The Go app is built twice, with TinyGo and with standard Go. Each app answers:

| Route | Response |
| --- | --- |
| `GET /` | `Hello World!` as text |
| `GET /json/:name` | `{"greeting":"Hello, <name>!","items":[1,2,3]}` |
| `POST /echo` | the posted `{name, items}` as `{name, count, sum}` |
| `GET /fib/:n` | the nth Fibonacci number, computed recursively |
| `GET /strings` | the length of 10,000 strings joined with commas (98889) |
| `GET /kv` | the KV value `greeting`, or `missing` |
| anything else | 404 `Not Found` |

## Building the apps

Build workers-lua first (`node --run build:wasm` and `node --run build` at the repository root). Then bundle each app into `bench/out/<app>` with wrangler's dry run, from the app's directory. Empty `bench/out/<app>` before rebuilding, as wrangler leaves old wasm files there and `run.ts` counts them in the upload size:

```sh
cd bench/apps/lua && npm install && ../../../node_modules/.bin/wrangler deploy --dry-run --outdir ../../out/lua
cd bench/apps/js && ../../../node_modules/.bin/wrangler deploy --dry-run --outdir ../../out/js
cd bench/apps/cgull && npm install && ../../../node_modules/.bin/wrangler deploy --dry-run --outdir ../../out/cgull
cd bench/apps/rust && ../../../node_modules/.bin/wrangler deploy --dry-run --outdir ../../out/rust
cd bench/apps/go && ../../../node_modules/.bin/wrangler deploy --dry-run --outdir ../../out/go
cd bench/apps/go && ../../../node_modules/.bin/wrangler deploy --dry-run -c wrangler.tinygo.jsonc --outdir ../../out/tinygo
```

- **rust** needs a Rust toolchain with the `wasm32-unknown-unknown` target and `worker-build` (`cargo install worker-build --locked`).
- **cgull** builds with wasi-sdk: its `build.mjs` uses `WASI_SDK_PATH`, or on Windows the wasi-sdk `node --run build:wasm` downloaded into `.cache`.
- **go** needs Go 1.26 or later, and **tinygo** also needs [TinyGo](https://tinygo.org) 0.42 or later on `PATH`, and Binaryen's `wasm-opt` on `PATH` or in `WASMOPT`.

## Running

```sh
node bench/apps/verify.ts   # checks every bundle in bench/out answers each route correctly
node bench/run.ts           # measures them, printing a table and writing bench/results.json
node bench/vm.ts            # times lua.wasm alone in Node
node bench/cpu.ts           # times CPU-bound Lua (bench/programs) in Node, interpreted and compiled
```

`run.ts` runs each bundle in workerd through Miniflare. It measures:

- **size:** the upload's scripts, wasm and data, raw and gzipped.
- **startup:** a new workerd instance until it's ready, which includes evaluating the app's modules.
- **first request:** the first request to that instance.
- **request times:** a driver Worker calls the app through a service binding in batches of sequential requests, and the best of several rounds is reported. A slow batch stops after a second. workerd's clock only advances across I/O, in whole milliseconds, so only a batch's mean is meaningful.

Apps take turns in each round, and in going first, so neither a change in the machine's load nor the order falls on one app. The numbers still vary a few percent from run to run.

To see what a change does to `cpu.ts`, run it with `--save before`, make the change, and run it with `--compare before`. It also times some fixed JavaScript, to allow for the machine running faster or slower the second time.
