-- WebSockets in a plain Worker, which accepts the socket and answers its messages while the connection lasts; for
-- sockets shared between requests, or that outlive an idle period, see the durable-objects example
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

local function isUpgrade(request)
	return request.headers:get('upgrade') == 'websocket'
end

-- Text is echoed, JSON commands are answered, binary frames come back reversed, and 'close' ends the connection
local function onMessage(socket, data)
	if type(data) ~= 'string' then
		-- a binary frame is an ArrayBuffer (see binaryType below), which frombytes reads as a Lua string of its bytes
		socket:send(js.tobytes(js.frombytes(data):reverse()))
		return
	end
	if data == 'close' then
		socket:close(4000, 'closed on request')
		return
	end
	local ok, command = pcall(worker.json.decode, data)
	if ok and type(command) == 'table' and command.op == 'add' then
		local sum = 0
		for _, n in ipairs(command.numbers or {}) do
			sum = sum + n
		end
		socket:send(worker.json.encode({ op = 'add', result = sum }))
		return
	end
	socket:send('echo: ' .. data)
end

router:get('/ws', function(request)
	if not isUpgrade(request) then
		return Response.text('Expected a WebSocket upgrade', { status = 426 })
	end
	local client, server = worker.websocket()
	server:accept()
	-- binary frames arrive as Blobs by default, which would need an extra await to read
	server.binaryType = 'arraybuffer'
	server:addEventListener('message', function(event)
		onMessage(server, event.data)
	end)
	server:send('welcome')
	return Response.websocket(client)
end)

-- GET /ticks?count=3&interval=100 sends numbered ticks on a timer, then closes
router:get('/ticks', function(request, route)
	if not isUpgrade(request) then
		return Response.text('Expected a WebSocket upgrade', { status = 426 })
	end
	local count = math.min(tonumber(route.query.count) or 3, 100)
	local interval = tonumber(route.query.interval) or 1000
	local client, server = worker.websocket()
	server:accept()
	-- the ticks are sent after the response, so waitUntil keeps the Worker running until they're done
	route.ctx:waitUntil(worker.spawn(function()
		for i = 1, count do
			worker.sleep(interval)
			server:send('tick ' .. i)
		end
		server:close(1000, 'done')
	end))
	return Response.websocket(client)
end)

return router
