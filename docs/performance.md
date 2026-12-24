# Performance

`bench/` holds the same small Worker written four ways: Lua with workers-lua, Rust with [workers-rs](https://github.com/cloudflare/workers-rs) 0.9.0, C with [cgull](https://github.com/matthewp/cgull) 0.8.0, and plain JavaScript as a baseline. Each is bundled with `wrangler deploy --dry-run` and run in workerd (through Miniflare) on one laptop.

Request times are the mean of thousands of sequential requests, made by another Worker calling the app through a service binding. So they include workerd's own overhead for a request. Each number is the median of three runs of the benchmark. Lower is better.

| | Lua | Rust | cgull | JS |
| --- | ---: | ---: | ---: | ---: |
| upload, gzip | 163 KiB | 78 KiB | 33 KiB | 1 KiB |
| upload | 431 KiB | 222 KiB | 89 KiB | 2 KiB |
| workerd startup | 209 ms | 200 ms | 200 ms | 214 ms |
| first request | 17 ms | 10 ms | 11 ms | 7 ms |
| `GET /` text | 178 µs | 198 µs | 212 µs | 152 µs |
| `GET /json/:name` | 177 µs | 211 µs | 222 µs | 157 µs |
| `POST /echo` (JSON in and out) | 246 µs | 275 µs | 274 µs | 209 µs |
| `GET /kv` | 972 µs | 944 µs | 1062 µs | 890 µs |
| `/strings` (join 10,000 strings) | 1372 µs | 1278 µs | 4566 µs | 668 µs |
| `/fib/25` (recursive) | 475 µs | 460 µs | 525 µs | 945 µs |

## What this shows

**Typical requests run faster than Rust's and C's, and close to JavaScript's.** The exception is KV, where Rust is about level. Routing, JSON, bodies and bindings take Lua about 10 to 20% longer than plain JavaScript, and most of each time is workerd's own work for a request. Timed inside workerd, without that, a Lua handler costs about 9 µs more than the same JavaScript one. That's entering the VM, routing and building the `Response` through the bridge.

**Numeric code compiles to Rust's speed.** `fib` compiles ahead of time, so it runs about as fast as Rust and C, and twice as fast as JavaScript. Interpreted, it took 14 ms. That's about 25 times slower, which is the gap PUC Lua has natively too.

**Loops over tables and strings gain less.** `/strings` runs 20 to 30% faster compiled than interpreted. It takes about 1.1 times as long as Rust and twice as long as JavaScript, and beats C. Most of its time goes on making and interning 10,000 strings, which compiling can't skip.

**It's the largest bundle.** lua-core.wasm carries an interpreter, the standard library and libc in 115 KiB gzipped. The snapshot adds 33 KiB, and compiled functions a few KiB. That's well within Workers' limits, at about twice Rust's. `--no-snapshot` brings it to about 136 KiB, with a first request 6 to 9 ms slower.

**The first request is slower.** It takes 17 ms, against 10 ms for Rust and 7 ms for JavaScript, because it compiles the interpreter's wasm as it runs: about 120 functions, mostly the 28 KB interpreter loop. The snapshot already skips booting the VM. Starting the VM as the module loads instead measured slower overall in workerd.

## Build choices

lua.wasm compiles the interpreter's hot path (the VM, tables, strings, the GC, the allocator and the bridge) for speed, and the rest for size.

Running Binaryen's `wasm-opt` on it saves under 5% gzipped while slowing the interpreter, so the build doesn't use it.

## Running it yourself

Build the apps, then run `node bench/run.ts`. [bench/README.md](../bench/README.md) has the steps.
