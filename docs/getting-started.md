# Getting started

workers-lua needs Node.js 24.10 or later and [wrangler](https://developers.cloudflare.com/workers/wrangler/). Start a Worker in an empty folder:

```sh
mkdir my-worker && cd my-worker
npm init -y
npm install --save-dev workers-lua wrangler
npx workers-lua init
npx wrangler dev
```

`workers-lua init` writes a `wrangler.jsonc`, a `src/main.lua`, a [test](testing.md) in `test/main.test.lua` and a `.luarc.json` for [types](types.md). The wrangler config runs `workers-lua build` as its [custom build](https://developers.cloudflare.com/workers/wrangler/custom-builds/), so `wrangler dev` rebuilds when `src/` changes and `wrangler deploy` builds before it uploads:

```jsonc
{
	"name": "my-worker",
	"main": "build/worker.js",
	"compatibility_date": "2026-12-01",
	"build": {
		"command": "npx workers-lua build",
		"watch_dir": "src"
	}
}
```

## Examples

See [examples/hello](../examples/hello) for a Worker with a router, middleware, a Durable Object with RPC, a `WorkerEntrypoint`, streaming, cookies, crypto and WebSockets. Smaller examples, most after the [workers-rs examples](https://github.com/cloudflare/workers-rs/tree/main/examples), each tested in `test/examples`:

| Example | Shows |
|---|---|
| [router](../examples/router) | a JSON API with `worker.router` and middleware |
| [custom-req](../examples/custom-req) | reading, copying and forwarding requests and responses |
| [fetcher](../examples/fetcher) | outbound `fetch()`, concurrently with `worker.all` |
| [abort-signal](../examples/abort-signal) | cancelling `fetch()` with an `AbortSignal` |
| [digest](../examples/digest) | Web Crypto: digests, HMAC and random values |
| [kv](../examples/kv) | Workers KV |
| [d1](../examples/d1) | D1 with migrations |
| [r2](../examples/r2) | R2, with ranges and conditional requests |
| [queue](../examples/queue) | a Queue producer and consumer |
| [durable-objects](../examples/durable-objects) | Durable Objects with SQLite, alarms and hibernating WebSockets |
| [websocket](../examples/websocket) | WebSockets without a Durable Object |
| [rpc-server](../examples/rpc-server), [rpc-client](../examples/rpc-client) | RPC between Workers over service bindings |
| [scheduled](../examples/scheduled) | Cron Triggers |
| [email](../examples/email) | receiving, replying to and sending email |
| [tcp-socket](../examples/tcp-socket) | TCP sockets, outbound and inbound |
| [static-assets](../examples/static-assets) | a single-page app from static assets, with its API in Lua |
| [test-server](../examples/test-server) | a project that `cf` builds from a `cloudflare.config.ts`, tested with `@cloudflare/test-server` |
