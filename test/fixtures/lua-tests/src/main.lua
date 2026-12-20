local worker = require('worker')
local greet = require('greet')

return {
	fetch = function(request, env)
		local name = request.url:match('/hello/(%w+)')
		if name then
			return greet(env.GREETING, name)
		end
		return worker.Response.json({ path = request.url }, { status = 404 })
	end,
}
