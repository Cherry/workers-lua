local js = require('js')
local worker = require('worker')

local Flow = worker.WorkflowEntrypoint()

-- step:do_ is step.do, since do is a Lua keyword
function Flow:run(event, step)
	local doubled = step:do_('double', function()
		return event.payload.n * 2
	end)
	local total = step:do_('add', function()
		return doubled + 1
	end)
	return { total = total, from = self.env.FROM }
end

return {
	-- the cloudflare: modules, which the generated Worker hands to Lua
	fetch = function()
		local sockets = require('cloudflare:sockets')
		local workers = require('cloudflare:workers')
		return js.typeof(sockets.connect) .. ' ' .. js.typeof(workers.WorkflowEntrypoint)
	end,
	Flow = Flow,
}
