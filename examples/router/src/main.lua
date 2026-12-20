-- A small JSON API: route parameters, query strings, request bodies, middleware and error handling
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

-- Kept in the isolate's memory, so it resets when the isolate does; the kv and d1 examples store data that lasts
local users = {}
local nextId = 1

local function jsonError(message, status)
	return Response.json({ error = message }, { status = status })
end

-- An error a route raises becomes a JSON 500 rather than workerd's own error page
router:use(function(_, _, next)
	local ok, result = pcall(next)
	if ok then
		return result
	end
	print('unhandled error: ' .. tostring(result))
	return jsonError('Internal Server Error', 500)
end)

-- /admin and everything under it needs the bearer token from the ADMIN_TOKEN variable. A prefix is matched against
-- the path the routes match, so //admin/stats is guarded as /admin/stats is.
router:use('/admin', function(request, route, next)
	local expected = 'Bearer ' .. route.env.ADMIN_TOKEN
	local given = request.headers:get('authorization') or ''
	if not worker.crypto.equal(given, expected) then
		return jsonError('Unauthorized', 401)
	end
	return next()
end)

router:get('/', function()
	return Response.text('Hello from the Lua router!')
end)

-- ?limit=2&offset=1 pages through the users in the order they were created
router:get('/users', function(_, route)
	local limit = tonumber(route.query.limit) or 10
	local offset = tonumber(route.query.offset) or 0
	local ids = {}
	for id in pairs(users) do
		ids[#ids + 1] = id
	end
	table.sort(ids)
	-- js.array keeps an empty page an array in the JSON, rather than {}
	local page = js.array()
	for i = offset + 1, math.min(offset + limit, #ids) do
		page[#page + 1] = users[ids[i]]
	end
	return Response.json({ users = page, total = #ids })
end)

router:get('/users/:id', function(_, route)
	local user = users[tonumber(route.params.id)]
	if not user then
		return jsonError('No user ' .. route.params.id, 404)
	end
	return Response.json(user)
end)

-- The body as a table, or nil and a response explaining what was wrong with it
local function readUser(request)
	local ok, body = pcall(request.json, request)
	if not ok then
		return nil, jsonError('The body must be JSON', 400)
	end
	if type(body.name) ~= 'string' or body.name == '' then
		return nil, jsonError('name must be a non-empty string', 422)
	end
	return body
end

router:post('/users', function(request)
	local body, problem = readUser(request)
	if not body then
		return assert(problem)
	end
	local user = { id = nextId, name = body.name }
	users[user.id] = user
	nextId = nextId + 1
	return Response.json(user, { status = 201, headers = { location = '/users/' .. user.id } })
end)

router:patch('/users/:id', function(request, route)
	local user = users[tonumber(route.params.id)]
	if not user then
		return jsonError('No user ' .. route.params.id, 404)
	end
	local body, problem = readUser(request)
	if not body then
		return assert(problem)
	end
	user.name = body.name
	return Response.json(user)
end)

router:delete('/users/:id', function(_, route)
	local id = tonumber(route.params.id)
	if not id or not users[id] then
		return jsonError('No user ' .. route.params.id, 404)
	end
	users[id] = nil
	return Response.new(nil, { status = 204 })
end)

-- A wildcard captures the rest of the path
router:get('/files/*', function(_, route)
	return Response.json({ path = route.params['*'] })
end)

router:get('/admin/stats', function()
	local count = 0
	for _ in pairs(users) do
		count = count + 1
	end
	return Response.json({ users = count })
end)

router:get('/boom', function()
	error('something went wrong')
end)

router:notFound(function(request, route)
	return jsonError('No route for ' .. request.method .. ' ' .. route.url.pathname, 404)
end)

return router
