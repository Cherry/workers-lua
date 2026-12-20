-- A chat room as a Durable Object: one instance per room name, holding its members' WebSockets and its messages
local js = require('js')
local worker = require('worker')

---@class Room: worker.DurableObject
---@field sql SqlStorage
local Room = worker.DurableObject()

-- Sends a message to everyone connected, including sockets accepted before the object last hibernated
local function broadcast(ctx, message)
	local data = worker.json.encode(message)
	for _, socket in ipairs(ctx:getWebSockets()) do
		-- a socket that is closing raises, and the others should still get the message
		pcall(socket.send, socket, data)
	end
end

function Room.new(ctx, env)
	local self = setmetatable({ ctx = ctx, env = env, sql = ctx.storage.sql }, Room)
	self.sql:exec([[
		CREATE TABLE IF NOT EXISTS messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			author TEXT NOT NULL,
			text TEXT NOT NULL,
			sent_at INTEGER NOT NULL
		)
	]])
	-- the runtime answers pings itself, without waking a hibernating object
	ctx:setWebSocketAutoResponse(js.new(js.global.WebSocketRequestResponsePair, 'ping', 'pong'))
	return self
end

-- The newest messages, oldest first
function Room:history(limit)
	return self.sql
		:exec('SELECT author, text, sent_at FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id', limit or 50)
		:toArray()
end

function Room:post(author, text)
	local message = { type = 'message', author = author, text = text, sent_at = os.time() }
	self.sql:exec('INSERT INTO messages (author, text, sent_at) VALUES (?, ?, ?)', author, text, message.sent_at)
	broadcast(self.ctx, message)
	return message
end

-- Clears the room after a delay, by an alarm that runs even if no request arrives meanwhile
function Room:expireIn(seconds)
	local at = js.global.Date:now() + seconds * 1000
	self.ctx.storage:setAlarm(at)
	return at
end

function Room:alarm()
	self.sql:exec('DELETE FROM messages')
	broadcast(self.ctx, { type = 'cleared' })
end

-- WebSocket upgrades: the socket is accepted by the object's context, so the object can hibernate while it is idle
function Room:fetch(request)
	if request.headers:get('upgrade') ~= 'websocket' then
		return worker.Response.text('Expected a WebSocket upgrade', { status = 426 })
	end
	local name = worker.query(request.url).name or 'anonymous'
	local client, server = worker.websocket()
	self.ctx:acceptWebSocket(server)
	-- kept with the socket through hibernation, unlike fields of self
	server:serializeAttachment({ name = name })
	broadcast(self.ctx, { type = 'joined', name = name })
	return worker.Response.websocket(client)
end

function Room:webSocketMessage(socket, data)
	local name = socket:deserializeAttachment().name
	self:post(name, data)
end

function Room:webSocketClose(socket)
	broadcast(self.ctx, { type = 'left', name = socket:deserializeAttachment().name })
end

return Room
