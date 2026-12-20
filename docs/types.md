# Types

workers-lua ships types for the [Lua language server](https://luals.github.io/) (LuaLS, the Lua extension for VS Code and most editors). They cover:

- `require('worker')`, `require('js')` and `require('worker.router')`
- the Workers runtime as Lua sees it: `Request`, `Response`, `Headers`, KV, D1, R2, Durable Objects, Queues and the rest

A method that returns a promise in JavaScript is typed as the value Lua gets after waiting. `env.CACHE:get('key')` on a KV namespace is a `string?`, not a promise.

## Your Env

Each build writes `build/types/env.lua`, the same idea as `wrangler types`. It holds an `Env` class with a field for each binding, var and secret in your `cloudflare.config.ts` or wrangler config and `.dev.vars`, across all environments and their `previews` blocks. Only the names are written, never the values.

When `cloudflare.config.ts` declares `exports` (`exports.durableObject`, `exports.workflow`, `exports.worker`), `build/types/env.lua` also adds fields to `Exports` so `ctx.exports` is typed too.

A binding of a kind that has no types here yet is a `JsObject`, which you can index and call as you like.

To write it without building, in a project you've just cloned for example, run `npx workers-lua types` (pass `--mode <name>` for a `cloudflare.config.ts` function config).

The `.luarc.json` that `init` writes points LuaLS at both sets of types:

```json
{
	"$schema": "https://raw.githubusercontent.com/LuaLS/vscode-lua/master/setting/schema.json",
	"runtime.version": "Lua 5.5",
	"workspace.library": ["node_modules/workers-lua/types", "build/types"]
}
```

## Annotating your code

Routes and router middleware are typed by `worker.router` without any annotations. For the rest, annotate the handlers table and your classes:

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
