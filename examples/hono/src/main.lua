-- A Hono app written in Lua, with Hono itself loaded from npm
local js = require('js')
local Hono = require('npm:hono').Hono

local function createApp()
	local app = js.new(Hono)

	-- next() waits for the route, so its response is there to add a header to
	app:use(function(c, next)
		next()
		c:header('x-powered-by', 'Lua')
	end)

	app:get('/', function(c)
		return c:text('This is Hono, in Lua')
	end)

	app:get('/users/:id', function(c)
		local id = c.req:param('id')
		return c:json({ id = id, name = 'user-' .. id })
	end)

	return app
end

-- Created in the first request, as npm packages don't exist during the build
local app

return {
	fetch = function(request, env, ctx)
		app = app or createApp()
		return app:fetch(request, env, ctx)
	end,
}
