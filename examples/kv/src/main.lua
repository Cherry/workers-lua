-- Notes kept in Workers KV: text values with metadata and expiry, listing by prefix, JSON values and streamed reads
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

-- PUT /notes/:key stores the body, and an x-ttl header (seconds, 60 or more) makes the note expire
router:put('/notes/:key', function(request, route)
	local options = {
		-- metadata is any JSON-serializable value, returned with the value and in list results
		metadata = { author = request.headers:get('x-author') or 'anonymous', length = tonumber(request.headers:get('content-length')) },
	}
	local ttl = tonumber(request.headers:get('x-ttl'))
	if ttl then
		options.expirationTtl = ttl
	end
	-- a rejected promise raises a Lua error, here when the TTL is under KV's minimum of 60 seconds
	local notes = route.env.NOTES
	local ok, err = pcall(notes.put, notes, route.params.key, request:text(), options)
	if not ok then
		return Response.text(tostring(err), { status = 400 })
	end
	return Response.new(nil, { status = 204 })
end)

router:get('/notes/:key', function(_, route)
	local result = route.env.NOTES:getWithMetadata(route.params.key)
	if result.value == nil then
		return Response.text('Not found', { status = 404 })
	end
	return Response.text(result.value, { headers = { ['x-author'] = result.metadata.author } })
end)

-- The 'stream' type hands back a ReadableStream, so a large value goes to the client without being read into Lua
router:get('/notes/:key/raw', function(_, route)
	local stream = route.env.NOTES:get(route.params.key, 'stream')
	if stream == nil then
		return Response.text('Not found', { status = 404 })
	end
	return Response.new(stream, { headers = { ['content-type'] = 'application/octet-stream' } })
end)

router:delete('/notes/:key', function(_, route)
	route.env.NOTES:delete(route.params.key)
	return Response.new(nil, { status = 204 })
end)

-- GET /notes?prefix=a&limit=10&cursor=... lists keys a page at a time
router:get('/notes', function(_, route)
	local query = route.query
	local list = route.env.NOTES:list({ prefix = query.prefix, limit = tonumber(query.limit), cursor = query.cursor })
	local keys = js.array()
	for _, key in ipairs(list.keys) do
		keys[#keys + 1] = { name = key.name, author = key.metadata and key.metadata.author, expiration = key.expiration }
	end
	return Response.json({ keys = keys, complete = list.list_complete, cursor = list.cursor })
end)

-- JSON values: the 'json' type parses the value, which then reads like a table
router:put('/settings', function(request, route)
	local settings = request:json()
	if type(settings.theme) ~= 'string' then
		return Response.text('theme is required', { status = 422 })
	end
	route.env.NOTES:put('settings', worker.json.encode(settings))
	return Response.new(nil, { status = 204 })
end)

router:get('/settings', function(_, route)
	local settings = route.env.NOTES:get('settings', 'json') or { theme = 'light' }
	return Response.json({ theme = settings.theme, fontSize = settings.fontSize or 14 })
end)

return router
