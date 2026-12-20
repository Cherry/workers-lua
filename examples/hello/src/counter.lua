-- A Durable Object that counts in its own storage, through fetch() or by RPC
local worker = require('worker')

---@class Counter: worker.DurableObject
local Counter = worker.DurableObject()

function Counter.new(ctx, env)
	return setmetatable({ ctx = ctx, env = env }, Counter)
end

-- An RPC method: stub:increment(by) from another Worker or Durable Object calls this
function Counter:increment(by)
	local storage = self.ctx.storage
	local count = (storage:get('count') or 0) + (by or 1)
	storage:put('count', count)
	return count
end

function Counter:fetch()
	return worker.Response.json({ count = self:increment() })
end

return Counter
