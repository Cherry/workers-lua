# Performance

`bench/` holds the same small Worker written five ways: Lua with workers-lua, Rust with [workers-rs](https://github.com/cloudflare/workers-rs) 0.9.0, C with [cgull](https://github.com/matthewp/cgull) 0.8.0, Go with [workers-go](https://github.com/syumai/workers-go) 0.36.0, and plain JavaScript as a baseline. The Go app is built with both compilers workers-go supports, TinyGo 0.45.0 and Go 1.27.2. Each is bundled with `wrangler deploy --dry-run` and run in workerd (through Miniflare) on one laptop.

Request times are the mean of thousands of sequential requests, made by another Worker calling the app through a service binding. So they include workerd's own overhead for a request. Each number is the median of three runs of the benchmark. Lower is better.

| | Lua | Rust | cgull | TinyGo | Go | JS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| upload, gzip | 162 KiB | 78 KiB | 32 KiB | 574 KiB | 1928 KiB | 1 KiB |
| upload | 431 KiB | 222 KiB | 89 KiB | 1582 KiB | 6936 KiB | 2 KiB |
| workerd startup | 167 ms | 168 ms | 165 ms | 176 ms | 199 ms | 165 ms |
| first request | 14 ms | 8 ms | 9 ms | 18 ms | 90 ms | 5 ms |
| `GET /` text | 169 µs | 194 µs | 205 µs | 1239 µs | 4357 µs | 147 µs |
| `GET /json/:name` | 175 µs | 193 µs | 212 µs | 1302 µs | 4453 µs | 151 µs |
| `POST /echo` (JSON in and out) | 233 µs | 266 µs | 270 µs | 1531 µs | 4794 µs | 197 µs |
| `GET /kv` | 832 µs | 869 µs | 878 µs | 2004 µs | 5346 µs | 782 µs |
| `/strings` (join 10,000 strings) | 968 µs | 830 µs | 3464 µs | 4082 µs | 7576 µs | 402 µs |
| `/fib/25` (recursive) | 440 µs | 440 µs | 440 µs | 1615 µs | 5440 µs | 845 µs |

## What this shows

**Typical requests run faster than Rust's, C's and Go's, and close to JavaScript's.** KV reads are closer, with Lua about 5% ahead of Rust and C. Routing, JSON and bodies take Lua about 15 to 20% longer than plain JavaScript, and most of each time is workerd's own work for a request. Timed inside workerd, without that, a Lua handler costs about 9 µs more than the same JavaScript one. That's entering the VM, routing and building the `Response` through the bridge.

**Go starts again for every request.** workers-go makes a new WebAssembly instance and boots the Go runtime in it each time, where workers-lua keeps its VM between requests. So short requests take about 7 times as long as Lua's with TinyGo, and 20 to 26 times with standard Go. In return, no Go state carries over from one request to the next.

**Numeric code compiles to Rust's speed.** `fib` compiles ahead of time, so it runs about as fast as Rust and C, and twice as fast as JavaScript. Interpreted, it took 14 ms. That's about 25 times slower, which is the gap PUC Lua has natively too.

**Loops over tables and strings gain less.** `/strings` runs 20 to 30% faster compiled than interpreted. It takes about 1.2 times as long as Rust and 2.4 times as long as JavaScript, and beats C and Go. Most of its time goes on making and interning 10,000 strings, which compiling can't skip.

**The bundle is larger than Rust's and C's.** lua-core.wasm carries an interpreter, the standard library and libc in 115 KiB gzipped. The snapshot adds 33 KiB, and compiled functions a few KiB. That's well within Workers' limits, at about twice Rust's, and under a third of TinyGo's. `--no-snapshot` brings it to about 136 KiB, with a first request 6 to 9 ms slower.

**The first request is slower.** It takes 14 ms, against 8 ms for Rust and 5 ms for JavaScript, because it compiles the interpreter's wasm as it runs: about 120 functions, mostly the 28 KB interpreter loop. The snapshot already skips booting the VM. Starting the VM as the module loads instead measured slower overall in workerd.

## Build choices

lua.wasm compiles the interpreter's hot path (the VM, tables, strings, the GC, the allocator and the bridge) for speed, and the rest for size.

Running Binaryen's `wasm-opt` on it saves under 5% gzipped while slowing the interpreter, so the build doesn't use it.

## Running it yourself

Build the apps, then run `node bench/run.ts`. [bench/README.md](../bench/README.md) has the steps.
