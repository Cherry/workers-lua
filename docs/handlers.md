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

`request`, `env`, `ctx` and the rest are the JavaScript objects themselves.

## Exports

The main module's table is the Worker's exports. The build loads it to see what it holds:

| In the table | Exported as |
| --- | --- |
| `fetch`, `scheduled`, `queue`, `email`, `tail`, `connect` | the default export's handlers |
| any other function, such as `ping = function(self, ...) end` | an RPC method of the default export, which becomes a `WorkerEntrypoint` |
| `worker.DurableObject()` classes, and classes your wrangler config binds or migrates as Durable Objects | a `DurableObject` class |
| `worker.WorkerEntrypoint()` classes | a named `WorkerEntrypoint`, for service bindings with an `entrypoint` |
| `worker.WorkflowEntrypoint()` classes, and classes your wrangler config's `workflows` name | a `WorkflowEntrypoint` class |

Every method of a class is callable by RPC, with arguments and results passed as structured-clonable values, except `new` and those named with a leading underscore. The same goes for the main table's functions. So name a helper that callers mustn't reach `_load` rather than `load`, or keep it a local function: a Worker bound to yours, or a client of a Durable Object's stub, can call anything else.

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

A `WorkerEntrypoint` or Workflow instance lives for one call; a Durable Object's instance lives as long as the object. If the main module can't load in Node at build time (say its top level needs a binding), the build warns and exports the classes your wrangler config names, Durable Objects with their event methods only.
