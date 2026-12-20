# Getting started

You need Node.js 24.10 or later and [wrangler](https://developers.cloudflare.com/workers/wrangler/). To start a Worker in an empty folder:

```sh
mkdir my-worker && cd my-worker
npm init -y
npm install --save-dev workers-lua wrangler
npx workers-lua init
npx wrangler dev
```

`workers-lua init` writes:

- `wrangler.jsonc`, the wrangler config
- `src/main.lua`, your Worker
- `test/main.test.lua`, a [test](testing.md)
- `.luarc.json`, for [types](types.md) in your editor
- `.gitignore`

The wrangler config runs `workers-lua build` as its [custom build](https://developers.cloudflare.com/workers/wrangler/custom-builds/), so `wrangler dev` rebuilds when `src/` changes and `wrangler deploy` builds before it uploads:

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

## Hello world

This is the `src/main.lua` that `init` wrote. What the file returns is the Worker, here a router with two routes:

```lua
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

router:get('/', function()
	return Response.text('Hello from Lua!')
end)

router:get('/hello/:name', function(_, route)
	return Response.json({ greeting = 'Hello, ' .. route.params.name .. '!' })
end)

return router
```

```sh
curl localhost:8787/hello/Lua
# {"greeting":"Hello, Lua!"}
```

## Add a binding

Bindings work as they do in JavaScript. Add a KV namespace to `wrangler.jsonc`:

```jsonc
"kv_namespaces": [{ "binding": "VISITS" }]
```

Then count visits with it, in a route above `return router`:

```lua
router:get('/visits', function(_, route)
	local kv = route.env.VISITS
	local count = tonumber(kv:get('count') or '0') + 1
	kv:put('count', tostring(count))
	return Response.text('Visit number ' .. count)
end)
```

```sh
curl localhost:8787/visits
# Visit number 1
curl localhost:8787/visits
# Visit number 2
```

That's most of what there is to know:

- `route.env.VISITS` is the real KV namespace, and you call its methods with `:`.
- `kv:get` returns a promise in JavaScript. In Lua it returns the value, with no `await`.
- `wrangler dev` keeps the namespace on your machine. `wrangler deploy` creates a real one the first time, since the binding has no id.

## Where next

- [Handlers and exports](handlers.md) for handlers other than `fetch`, Durable Objects, RPC and Workflows
- [Bindings](bindings.md) for D1, R2, Queues and the rest
- [Testing](testing.md) for the test `init` wrote, which `npx workers-lua test` runs
- [Examples](../examples) for a whole Worker on each of these, starting with [hello](../examples/hello)
