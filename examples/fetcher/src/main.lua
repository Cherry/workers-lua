-- Outbound fetch(): reading JSON from an API, requests in parallel, streaming a body through, and posting JSON
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

local POKEAPI = 'https://pokeapi.co/api/v2/pokemon/'

-- A Pokémon's summary, or nil and the status to answer with
local function fetchPokemon(name)
	local response = worker.fetch(POKEAPI .. name, { headers = { accept = 'application/json' } })
	if response.status == 404 then
		return nil, 404
	elseif not response.ok then
		return nil, 502
	end
	local pokemon = response:json()
	local types = js.array()
	for _, slot in ipairs(pokemon.types) do
		types[#types + 1] = slot.type.name
	end
	return { id = pokemon.id, name = pokemon.name, height = pokemon.height, types = types, sprite = pokemon.sprites.front_default }
end

router:get('/pokemon/:name', function(_, route)
	local pokemon, status = fetchPokemon(route.params.name)
	if not pokemon then
		return Response.json({ error = 'Could not fetch ' .. route.params.name }, { status = status })
	end
	return Response.json(pokemon)
end)

-- worker.all runs both fetches at once, so this takes as long as the slower one rather than both
router:get('/compare/:a/:b', function(_, route)
	local a, b = worker.all(function()
		return fetchPokemon(route.params.a)
	end, function()
		return fetchPokemon(route.params.b)
	end)
	if not a or not b then
		return Response.json({ error = 'Could not fetch both' }, { status = 502 })
	end
	local taller = a.height >= b.height and a.name or b.name
	return Response.json({ taller = taller, heights = { [a.name] = a.height, [b.name] = b.height } })
end)

-- The image streams from the upstream to the client without passing through Lua
router:get('/sprite/:name', function(_, route)
	local pokemon, status = fetchPokemon(route.params.name)
	if not pokemon then
		return Response.text('Not found', { status = status })
	end
	local upstream = worker.fetch(pokemon.sprite)
	-- a fetched response's headers can't be changed, so this copies it with new ones
	local response = Response.new(upstream.body, upstream)
	response.headers:set('cache-control', 'public, max-age=86400')
	return response
end)

-- Forwards a JSON body to the WEBHOOK_URL variable, with a header the receiver can use to tell where it came from
router:post('/notify', function(request, route)
	local event = request:json()
	local response = worker.fetch(route.env.WEBHOOK_URL, {
		method = 'POST',
		headers = { ['content-type'] = 'application/json', ['x-source'] = 'workers-lua' },
		body = worker.json.encode({ event = event.type, at = os.time() }),
	})
	return Response.json({ delivered = response.ok, status = response.status })
end)

return router
