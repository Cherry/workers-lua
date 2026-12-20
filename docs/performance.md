# Performance

`bench/` holds the same small Worker written four ways: Lua with workers-lua, Rust with [workers-rs](https://github.com/cloudflare/workers-rs) 0.9.0, C with [cgull](https://github.com/matthewp/cgull) 0.8.0, and plain JavaScript as a baseline. Each is bundled with `wrangler deploy --dry-run` and run in workerd (through Miniflare) on one laptop.

Request times are the mean of thousands of sequential requests, made by another Worker calling the app through a service binding. So they include workerd's own overhead for a request. Lower is better.

| | Lua | Rust | cgull | JS |
| --- | ---: | ---: | ---: | ---: |
| upload, gzip | 155 KiB | 78 KiB | 33 KiB | 1 KiB |
| upload | 411 KiB | 222 KiB | 89 KiB | 2 KiB |
| workerd startup | 249 ms | 266 ms | 248 ms | 231 ms |
| first request | 18 ms | 12 ms | 14 ms | 6 ms |
| `GET /` text | 187 µs | 208 µs | 231 µs | 159 µs |
| `GET /json/:name` | 191 µs | 209 µs | 248 µs | 154 µs |
| `POST /echo` (JSON in and out) | 256 µs | 281 µs | 305 µs | 235 µs |
| `GET /kv` | 1073 µs | 1119 µs | 1183 µs | 1004 µs |
| `/strings` (join 10,000 strings) | 956 µs | 882 µs | 4088 µs | 420 µs |
| `/fib/25` (recursive) | 450 µs | 430 µs | 480 µs | 870 µs |

## What this shows

**Typical requests run faster than Rust's and C's, and close to JavaScript's.** Routing, JSON, bodies and bindings take Lua 5 to 25% longer than plain JavaScript, and most of each time is workerd's own work for a request. Timed inside workerd, without that, a Lua handler costs about 9 µs more than the same JavaScript one. That's entering the VM, routing and building the `Response` through the bridge.

**Numeric code compiles to Rust's speed.** `fib` compiles ahead of time, so it runs about as fast as Rust and C, and twice as fast as JavaScript. Interpreted, it took 12.7 ms. That's about 25 times slower, which is the gap PUC Lua has natively too.

**Loops over tables and strings gain less.** `/strings` runs 15 to 25% faster compiled than interpreted. It takes about 1.1 times as long as Rust and 2.3 times as long as JavaScript, and beats C. Most of its time goes on making and interning 10,000 strings, which compiling can't skip.

**It's the largest bundle.** lua-core.wasm carries an interpreter, the standard library and libc in 111 KiB gzipped. The snapshot adds 34 KiB, and compiled functions a few KiB. That's well within Workers' limits, at about twice Rust's. `--no-snapshot` brings it to about 130 KiB, with a first request about 2 ms slower.

**The first request is slower.** It takes 18 ms, against 12 ms for Rust and 6 ms for JavaScript, because it compiles the interpreter's wasm as it runs: about 120 functions, mostly the 28 KB interpreter loop. The snapshot already skips booting the VM. Starting the VM as the module loads instead measured slower overall in workerd.

## Build choices

lua.wasm compiles the interpreter's hot path (the VM, tables, strings, the GC, the allocator and the bridge) for speed, and the rest for size.

Running Binaryen's `wasm-opt` on it saves under 5% gzipped while slowing the interpreter, so the build doesn't use it.

## Running it yourself

Build the apps, then run `node bench/run.ts`. [bench/README.md](../bench/README.md) has the steps.
