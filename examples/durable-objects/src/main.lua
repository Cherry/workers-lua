-- A chat service: each room is a Durable Object, reached by name from any request
local worker = require('worker')
local Router = require('worker.router')
local Room = require('room')

local Response = worker.Response
local router = Router.new()

local function room(route)
	local rooms = route.env.ROOMS
	return rooms:get(rooms:idFromName(route.params.name))
end

-- WebSocket upgrades go to the room's own fetch handler
router:get('/rooms/:name/ws', function(request, route)
	return room(route):fetch(request)
end)

-- The rest are RPC calls to the room's methods
router:get('/rooms/:name/messages', function(_, route)
	return Response.json({ messages = room(route):history(tonumber(route.query.limit)) })
end)

router:post('/rooms/:name/messages', function(request, route)
	local body = request:json()
	if type(body.author) ~= 'string' or type(body.text) ~= 'string' then
		return Response.json({ error = 'author and text are required' }, { status = 422 })
	end
	return Response.json(room(route):post(body.author, body.text), { status = 201 })
end)

-- POST /rooms/:name/expire?seconds=60 clears the room's history after that long
router:post('/rooms/:name/expire', function(_, route)
	local at = room(route):expireIn(tonumber(route.query.seconds) or 60)
	return Response.json({ expiresAt = at }, { status = 202 })
end)

return {
	fetch = router.fetch,
	Room = Room,
}
