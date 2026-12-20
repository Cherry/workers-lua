-- The bindings that have no example of their own, each called as the Workers docs call it
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

router:get('/limit/:key', function(_, route)
	return Response.json(route.env.LIMITER:limit({ key = route.params.key }))
end)

router:post('/events', function(request, route)
	local url = request.url
	route.env.EVENTS:writeDataPoint({ indexes = { 'checkout' }, blobs = { request.method, url }, doubles = { 1, #url / 2 } })
	return Response.new(nil, { status = 204 })
end)

router:get('/secret', function(_, route)
	return Response.new(route.env.TOKEN:get())
end)

router:get('/version', function(_, route)
	local version = route.env.VERSION
	return Response.json({ id = version.id, tag = version.tag, timestamp = version.timestamp })
end)

return { fetch = router.fetch }
