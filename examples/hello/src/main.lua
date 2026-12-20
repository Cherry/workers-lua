local worker = require('worker')
local Router = require('worker.router')
local Counter = require('counter')

local Response = worker.Response
local router = Router.new()

-- middleware runs before every route; this one adds a header to whatever the route returns, copying the response
-- since one from fetch() has immutable headers
router:use(function(_, _, next)
	local original = next()
	local response = Response.new(original.body, original)
	response.headers:set('x-powered-by', 'Lua')
	return response
end)

router:get('/', function()
	return Response.text('Hello from ' .. _VERSION .. '!')
end)

router:get('/hello/:name', function(_, route)
	return Response.json({ greeting = 'Hello, ' .. route.params.name .. '!' })
end)

-- request:json() waits for the body; the parsed object reads like a table
router:post('/echo', function(request)
	local body = request:json()
	return Response.json({ name = body.name, items = #body.items })
end)

-- pcall catches Lua errors as usual, and an uncaught one fails the request with a 500
router:get('/divide/:a/:b', function(_, route)
	local ok, result = pcall(function()
		return tonumber(route.params.a) // tonumber(route.params.b)
	end)
	if not ok then
		return Response.error(tostring(result), 400)
	end
	return Response.json({ result = result })
end)

-- Durable Object stubs and their calls work as they do from JavaScript
router:get('/counter/:name', function(_, route)
	local counters = route.env.COUNTER
	local stub = counters:get(counters:idFromName(route.params.name))
	if route.query.by then
		return Response.json({ count = stub:increment(tonumber(route.query.by)) })
	end
	return stub:fetch('https://counter/increment')
end)

-- RPC to a WorkerEntrypoint over a service binding
router:get('/greet/:name', function(_, route)
	return Response.text(route.env.GREETER:greet(route.params.name))
end)

-- each write reaches the client as it's made
router:get('/stream', function()
	return Response.stream(function(write)
		for i = 1, 3 do
			write('chunk ' .. i .. '\n')
		end
	end)
end)

router:get('/cookies', function(request)
	local cookies = worker.cookies.parse(request)
	local visits = tonumber(cookies.visits or '0') + 1
	local headers = { ['set-cookie'] = worker.cookies.serialize('visits', tostring(visits), { path = '/', httpOnly = true }) }
	return Response.text('visit ' .. visits, { headers = headers })
end)

router:get('/sha256/:text', function(_, route)
	return Response.text(worker.hex.encode(worker.crypto.digest('sha256', route.params.text)))
end)

-- A WebSocket that echoes what it receives
router:get('/ws', function(request)
	if request.headers:get('upgrade') ~= 'websocket' then
		return Response.text('Expected a WebSocket upgrade', { status = 426 })
	end
	local client, server = worker.websocket()
	server:accept()
	server:addEventListener('message', function(event)
		server:send('echo: ' .. event.data)
	end)
	return Response.websocket(client)
end)

-- A WorkerEntrypoint: other Workers call its methods over a service binding
---@class Greeter: worker.WorkerEntrypoint
local Greeter = worker.WorkerEntrypoint()

function Greeter:greet(name)
	return 'Hello, ' .. name .. ', from ' .. self.env.GREETING_FROM
end

return {
	fetch = router.fetch,
	-- functions besides the handlers are RPC methods of the Worker itself, for service bindings to it
	ping = function()
		return 'pong'
	end,
	Counter = Counter,
	Greeter = Greeter,
}
