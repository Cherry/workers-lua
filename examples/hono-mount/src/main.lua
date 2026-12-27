-- The routes under /lua, which Hono's mount() takes off the path: /lua/users/1 arrives here as /users/1
local Response = require('worker').Response
local Router = require('worker.router')

local router = Router.new()

router:get('/users/:id', function(_, route)
	local id = route.params.id
	return Response.json({ id = id, name = 'user-' .. id })
end)

return router
