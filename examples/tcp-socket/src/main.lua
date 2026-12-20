-- TCP sockets both ways: connect() opens a connection from the Worker to a TCP server, and the connect handler
-- answers connections made to the Worker on the ports in wrangler.jsonc
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')
local connect = require('cloudflare:sockets').connect

local Response = worker.Response
local router = Router.new()

-- POST /echo sends the body to the echo server and streams the server's reply back to the client
router:post('/echo', function(request, route)
	local socket = connect({ hostname = route.env.ECHO_HOST, port = tonumber(route.env.ECHO_PORT) })
	-- the body is piped before responding, since workerd stops reading it once the response is returned; the pipe closes
	-- the socket's writable side at the end, telling the server we've finished
	request.body:pipeTo(socket.writable)
	return Response.new(socket.readable, { headers = { ['content-type'] = 'application/octet-stream' } })
end)

-- GET /ping?message=hi sends a line and reads the line the server answers with
router:get('/ping', function(_, route)
	local socket = connect({ hostname = route.env.ECHO_HOST, port = tonumber(route.env.ECHO_PORT) })
	local info = socket.opened
	local writer = socket.writable:getWriter()
	writer:write(js.tobytes((route.query.message or 'PING') .. '\r\n'))
	local line = ''
	for chunk in worker.chunks(socket.readable) do
		line = line .. chunk
		if line:find('\n', 1, true) then
			break
		end
	end
	socket:close()
	return Response.json({ line = line:match('^[^\r\n]*'), remote = js.await(info).remoteAddress })
end)

-- Answers TCP connections to the Worker: each line that arrives is sent back in upper case, until QUIT
local function serve(socket)
	local writer = socket.writable:getWriter()
	local buffered = ''
	for chunk in worker.chunks(socket.readable) do
		buffered = buffered .. chunk
		for line in buffered:gmatch('([^\r\n]*)\r?\n') do
			if line == 'QUIT' then
				writer:write(js.tobytes('BYE\n'))
				writer:close()
				return
			end
			writer:write(js.tobytes(line:upper() .. '\n'))
		end
		buffered = buffered:match('[^\n]*$')
	end
	writer:close()
end

return {
	fetch = router.fetch,
	connect = serve,
}
