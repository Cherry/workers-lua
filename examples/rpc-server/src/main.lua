-- An RPC server: other Workers call its functions through a service binding, as if they were local
local worker = require('worker')

-- A named entrypoint, for service bindings with "entrypoint": "Calculator"
---@class Calculator: worker.WorkerEntrypoint
local Calculator = worker.WorkerEntrypoint()

function Calculator:add(a, b)
	return a + b
end

-- An error raised here is thrown in the calling Worker, with the same message
function Calculator:divide(a, b)
	if b == 0 then
		error('cannot divide by zero', 0)
	end
	return a / b
end

-- Tables travel both ways: the caller's array arrives as a table, and the result goes back as an object
function Calculator:stats(numbers)
	local sum, min, max = 0, math.huge, -math.huge
	for _, n in ipairs(numbers) do
		sum = sum + n
		min = math.min(min, n)
		max = math.max(max, n)
	end
	if #numbers == 0 then
		return { count = 0 }
	end
	return { count = #numbers, sum = sum, mean = sum / #numbers, min = min, max = max }
end

-- A function the caller passes becomes a stub that calls back into the caller's Worker
function Calculator:map(numbers, fn)
	local results = {}
	for i, n in ipairs(numbers) do
		results[i] = fn(n)
	end
	return results
end

-- The variables of this Worker, not the caller's
function Calculator:describe()
	return 'Calculator ' .. self.env.VERSION
end

return {
	fetch = function()
		return 'This Worker answers RPC calls; see the rpc-client example'
	end,
	-- functions besides the handlers are methods of the default entrypoint, for a service binding without an entrypoint
	add = function(_, a, b)
		return a + b
	end,
	Calculator = Calculator,
}
