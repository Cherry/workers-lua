-- Cancelling fetch() with AbortSignal: a signal that is already aborted, a timeout, and racing two mirrors
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local AbortController = js.global.AbortController
local AbortSignal = js.global.AbortSignal
local Promise = js.global.Promise
local router = Router.new()

-- A failed fetch raises the JavaScript exception, a DOMException named AbortError or TimeoutError here
local function failure(err)
	return Response.json({ error = err.name, message = err.message }, { status = 504 })
end

-- An aborted signal fails the fetch before it starts
router:get('/abort', function(_, route)
	local ok, result = pcall(worker.fetch, route.env.UPSTREAM .. '/', { signal = AbortSignal.abort() })
	if not ok then
		return failure(result)
	end
	return Response.text('Unexpected success: ' .. result:text())
end)

-- GET /timeout/<path>?ms=500 gives the upstream ms milliseconds to answer, body included
router:get('/timeout/*', function(_, route)
	local ms = tonumber(route.query.ms) or 2000
	local ok, result = pcall(function()
		local response = worker.fetch(route.env.UPSTREAM .. '/' .. route.params['*'], { signal = AbortSignal.timeout(ms) })
		return response:text()
	end)
	if not ok then
		return failure(result)
	end
	return Response.text('Got response: ' .. result)
end)

-- Asks every mirror at once and answers with the first to respond, aborting the requests still waiting
router:get('/mirrors/*', function(_, route)
	local controller = js.new(AbortController)
	local requests = {}
	for mirror in route.env.MIRRORS:gmatch('[^,]+') do
		-- nowait starts the fetch and hands back its promise, so all of them run together
		requests[#requests + 1] = js.nowait(js.global.fetch, mirror .. '/' .. route.params['*'], { signal = controller.signal })
	end
	local first = Promise.any(requests)
	-- the signal also governs reading a body, so the winner's is read before aborting the rest
	local body = first:text()
	controller:abort()
	return Response.text(body, { headers = { ['x-mirror'] = js.new(js.global.URL, first.url).host } })
end)

return router
