# Handlers and exports

## Handlers

`src/main.lua` returns a table of handlers, like a JavaScript Worker's default export:

```lua
return {
	fetch = function(request, env, ctx) return 'Hello!' end, -- a Response, or a string for a 200 text response
	scheduled = function(controller, env, ctx) end,
	queue = function(batch, env, ctx) end,
	email = function(message, env, ctx) end,
	tail = function(events, env, ctx) end,
	connect = function(socket, env, ctx) end,
}
```

`request`, `env`, `ctx` and the other arguments are the real JavaScript objects, not copies. [JavaScript values](js-values.md) covers how to use them from Lua.

## Tracing

Custom spans are on `ctx.tracing` (or `require('cloudflare:workers').tracing`). Active spans stay active across yields, and `span:end_()` calls JavaScript's `span.end()` since `end` is a Lua keyword:

```lua
local other = ctx.tracing:startSpan('linked-work')
local linked = other:spanContext()
other:end_()

local result = ctx.tracing:startActiveSpan('load-order', function(span)
	span:setAttributes({ ['order.id'] = id })
	span:addLink({ context = linked })
	local order = env.DB:prepare('SELECT * FROM orders WHERE id = ?'):bind(id):first()
	if not order then
		span:setStatus({ code = 'error', message = 'order not found' })
		return nil
	end
	span:setStatus({ code = 'ok' })
	return order
end)
```

`enterSpan`, `withActiveSpan`, `getActiveSpan`, `addLinks`, `updateName` and `recordException` work the same way.

## Exports

The table your main module returns is the Worker's exports. The build loads the module to see what's in it:

| In the table | Exported as |
| --- | --- |
| `fetch`, `scheduled`, `queue`, `email`, `tail`, `connect` | the default export's handlers |
| any other function, such as `ping = function(self, ...) end` | an RPC method of the default export, which becomes a `WorkerEntrypoint` |
| `worker.DurableObject()` classes, and classes your wrangler config binds or migrates as Durable Objects | a `DurableObject` class |
| `worker.WorkerEntrypoint()` classes | a named `WorkerEntrypoint`, for service bindings with an `entrypoint` |
| `worker.WorkflowEntrypoint()` classes, and classes your wrangler config's `workflows` name | a `WorkflowEntrypoint` class |

Every method on a class is callable over RPC, except `new` and anything named with a leading underscore. The same goes for functions in the main table. Arguments and results are passed as structured-cloneable values.

That means everything else is public: a Worker bound to yours, or a client holding a Durable Object's stub, can call it. Keep a private helper as a local function, or name it `_load` rather than `load`.

```lua
local worker = require('worker')

-- A Durable Object: stub:increment(5) calls this from another Worker or object
local Counter = worker.DurableObject()

function Counter.new(ctx, env) -- optional: without it, the instance is { ctx = ctx, env = env }
	return setmetatable({ ctx = ctx, env = env }, Counter)
end

function Counter:increment(by)
	local count = (self.ctx.storage:get('count') or 0) + by
	self.ctx.storage:put('count', count)
	return count
end

function Counter:fetch(request) -- also alarm, webSocketMessage, webSocketClose and webSocketError
	return worker.Response.json({ count = self:increment(1) })
end

-- A named entrypoint: a service binding with "entrypoint": "Greeter" calls env.GREETER:greet('you')
local Greeter = worker.WorkerEntrypoint()

function Greeter:greet(name)
	return 'Hello, ' .. name .. ', from ' .. self.env.GREETING_FROM
end

-- A Workflow: each step:do_ (step.do, since do is a Lua keyword) runs once and is retried on failure
local Flow = worker.WorkflowEntrypoint()

function Flow:run(event, step)
	local user = step:do_('load user', function() return loadUser(self.env, event.payload.id) end)
	step:sleep('wait', '1 hour')
	return { notified = user.email }
end

return { fetch = router.fetch, Counter = Counter, Greeter = Greeter, Flow = Flow }
```

A `WorkerEntrypoint` or Workflow instance lasts for one call. A Durable Object's instance lasts as long as the object does.

## Using it from JavaScript

`build/worker.js` is an ordinary module, so a JavaScript or TypeScript Worker can import it and pass some of its requests to Lua. This [Hono](https://hono.dev) app has Lua answer everything under `/lua`:

```ts
import { Hono } from 'hono';
import { mount } from 'hono/mount';

import luaApp from '../build/worker.js';

const app = new Hono();

app.all('/lua/*', mount(luaApp.fetch));

export default app;
```

Point `main` in your wrangler config at that file, and leave the `build` command as it is. The build also writes `build/worker.d.ts`, so TypeScript knows the import's types.

- If the main table has RPC methods, the default export is a class and has no `luaApp.fetch`. Put the methods on a `worker.WorkerEntrypoint()` class instead.
- Export the Lua Worker's classes again from your entry, with `export { Counter } from '../build/worker.js'` for example.

The [hono-mount example](../examples/hono-mount) is the whole Worker. You can also [write the Hono app in Lua](../examples/hono).

## When the build can't load your main module

The build loads your main module in Node, so a top level that needs a binding (for example) will fail there. When that happens the build warns you and exports only the classes your wrangler config names, without RPC methods. Durable Objects still get their event methods: `fetch`, `alarm`, `webSocketMessage`, `webSocketClose` and `webSocketError`.

To avoid it, read bindings inside handlers and methods, not at the top level.
