-- An RPC client: calls the rpc-server Worker's functions through service bindings
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

-- SERVER binds the server's default entrypoint, whose methods are its main module's functions
router:get('/add/:a/:b', function(_, route)
	local sum = route.env.SERVER:add(tonumber(route.params.a), tonumber(route.params.b))
	return Response.json({ sum = sum })
end)

-- CALCULATOR binds its Calculator entrypoint
router:get('/divide/:a/:b', function(_, route)
	local calculator = route.env.CALCULATOR
	local ok, result = pcall(calculator.divide, calculator, tonumber(route.params.a), tonumber(route.params.b))
	if not ok then
		-- the server's error arrives as a JavaScript Error
		return Response.json({ error = result.message }, { status = 400 })
	end
	return Response.json({ quotient = result })
end)

router:post('/stats', function(request, route)
	return Response.json(route.env.CALCULATOR:stats(request:json()))
end)

-- The server calls this Lua function back for every number
router:get('/squares/:n', function(_, route)
	local numbers = js.array()
	for i = 1, tonumber(route.params.n) do
		numbers[i] = i
	end
	local squares = route.env.CALCULATOR:map(numbers, function(x)
		return x * x
	end)
	return Response.json({ squares = squares })
end)

router:get('/', function(_, route)
	return Response.text(route.env.CALCULATOR:describe())
end)

return router
