-- The benchmark app: the same endpoints as the js, rust, cgull and go apps
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

local function fib(n)
	if n < 2 then
		return n
	end
	return fib(n - 1) + fib(n - 2)
end

router:get('/', function()
	return Response.text('Hello World!')
end)

router:get('/json/:name', function(_, route)
	return Response.json({ greeting = 'Hello, ' .. route.params.name .. '!', items = { 1, 2, 3 } })
end)

router:post('/echo', function(request)
	local body = request:json()
	local items = body.items
	local sum = 0
	for _, item in ipairs(items) do
		sum = sum + item
	end
	return Response.json({ name = body.name, count = #items, sum = sum })
end)

router:get('/fib/:n', function(_, route)
	return Response.text(tostring(fib(tonumber(route.params.n))))
end)

router:get('/strings', function()
	local parts = {}
	for i = 0, 9999 do
		parts[#parts + 1] = 'item-' .. i
	end
	return Response.text(tostring(#table.concat(parts, ',')))
end)

router:get('/kv', function(_, route)
	return Response.text(route.env.KV:get('greeting') or 'missing')
end)

return router
