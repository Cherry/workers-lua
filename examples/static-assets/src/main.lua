-- A Worker with static assets: files in public/ are served without running the Worker, except under /api/, which
-- runs the Worker first (run_worker_first in wrangler.jsonc), and the Worker reads assets itself through env.ASSETS
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

-- An asset read through the ASSETS binding, as the parsed JSON it holds
local function readJsonAsset(route, path)
	local response = route.env.ASSETS:fetch(js.new(js.global.URL, path, route.url.origin).href)
	if not response.ok then
		error('missing asset ' .. path)
	end
	return response:json()
end

-- GET /api/products?q=mug filters the catalogue in public/data/products.json
router:get('/api/products', function(_, route)
	local search = (route.query.q or ''):lower()
	local products = js.array()
	for _, product in ipairs(readJsonAsset(route, '/data/products.json')) do
		if product.name:lower():find(search, 1, true) then
			products[#products + 1] = product
		end
	end
	return Response.json({ products = products })
end)

router:get('/api/products/:id', function(_, route)
	local id = tonumber(route.params.id)
	for _, product in ipairs(readJsonAsset(route, '/data/products.json')) do
		if product.id == id then
			return Response.json(product)
		end
	end
	return Response.json({ error = 'No such product' }, { status = 404 })
end)

router:get('/api/*', function(_, route)
	return Response.json({ error = 'No API route /api/' .. route.params['*'] }, { status = 404 })
end)

-- Requests outside /api/ reach the Worker only when no file matches; the assets binding answers those too
router:notFound(function(request, route)
	return route.env.ASSETS:fetch(request)
end)

return router
