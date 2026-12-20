# Types

workers-lua ships types for the [Lua language server](https://luals.github.io/) (LuaLS, the Lua extension for VS Code and most editors): for `require('worker')`, `require('js')` and `require('worker.router')`, and for the Workers runtime as Lua sees it (`Request`, `Response`, `Headers`, KV, D1, R2, Durable Objects, Queues and the rest), with methods that return a promise in JavaScript typed as the value they wait for.

Like `wrangler types`, each build writes `build/types/env.lua`, an `Env` class with a field for each binding, var and secret in your wrangler config and `.dev.vars` (their names, never their values), across all environments and their `previews` blocks. `npx workers-lua types` writes it without building, for a project you've just cloned. The `.luarc.json` that `init` writes points LuaLS at both:

```json
{
	"$schema": "https://raw.githubusercontent.com/LuaLS/vscode-lua/master/setting/schema.json",
	"runtime.version": "Lua 5.5",
	"workspace.library": ["node_modules/workers-lua/types", "build/types"]
}
```

Routes and router middleware are typed from `worker.router`. Annotate the handlers table and your classes to type the rest:

```lua
---@class Counter: worker.DurableObject
local Counter = worker.DurableObject()

function Counter:increment(by)
	local count = (self.ctx.storage:get('count') or 0) + by -- self.ctx is a DurableObjectState
	self.ctx.storage:put('count', count)
	return count
end

---@type worker.Handlers
local handlers = {
	fetch = function(request, env, ctx) -- a Request, your Env and an ExecutionContext
		local value = env.CACHE:get('key') -- string?, with CACHE a KVNamespace in the wrangler config
		return value or 'missing'
	end,
	Counter = Counter,
}

return handlers
```
