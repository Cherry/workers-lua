-- Named counters, each a Durable Object, in a project that cf builds: test/api.test.ts runs its Build Output with
-- @cloudflare/test-server
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response

-- workers-lua types the env from a wrangler config, which this project doesn't have, so the language server is told here
---@class Env
---@field GREETING string

---@class Counter: worker.DurableObject
---@field sql SqlStorage
local Counter = worker.DurableObject()

function Counter.new(ctx, env)
	local self = setmetatable({ ctx = ctx, env = env, sql = ctx.storage.sql }, Counter)
	self.sql:exec('CREATE TABLE IF NOT EXISTS counts (id INTEGER PRIMARY KEY, count INTEGER NOT NULL)')
	return self
end

function Counter:read()
	local rows = self.sql:exec('SELECT count FROM counts WHERE id = 1'):toArray()
	return rows[1] and rows[1].count or 0
end

function Counter:increment(by)
	self.sql:exec('INSERT INTO counts (id, count) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET count = count + excluded.count', by or 1)
	return self:read()
end

-- cloudflare.config.ts declares Counter in exports, which is what puts its namespace in ctx.exports
local function counter(ctx, name)
	return ctx.exports.Counter:getByName(name)
end

local router = Router.new()

router:get('/', function(_, route)
	return route.env.GREETING
end)

router:get('/counters/:name', function(_, route)
	return Response.json({ count = counter(route.ctx, route.params.name):read() })
end)

router:post('/counters/:name', function(_, route)
	return Response.json({ count = counter(route.ctx, route.params.name):increment(tonumber(route.query.by)) })
end)

router:get('/boom', function()
	error('this route always fails')
end)

return {
	fetch = router.fetch,
	-- counts the runs of each Cron Trigger, under its schedule
	scheduled = function(controller, _, ctx)
		counter(ctx, controller.cron):increment()
	end,
	-- an RPC method of the default export, for service bindings and for tests
	total = function(self, ...)
		local sum = 0
		for _, name in ipairs({ ... }) do
			sum = sum + counter(self.ctx, name):read()
		end
		return sum
	end,
	Counter = Counter,
}
