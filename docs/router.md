# The router

```lua
local Router = require('worker.router')
local router = Router.new()

router:use(function(request, route, next) -- middleware, run in order before the routes
	if not request.headers:get('authorization') then
		return worker.Response.text('Unauthorized', { status = 401 })
	end
	return next()
end)
router:get('/users/:id', function(request, route)
	-- route.params.id, route.query (the query parameters), route.env, route.ctx, route.url (a URL object)
end)
router:post('/users', handler)         -- also put, patch, delete, options and any
router:get('/static/*', handler)       -- route.params['*'] is the rest of the path, as it is
router:notFound(handler)

return router                          -- or { fetch = router.fetch, ... }
```

Routes are tried in order. A path that matches with another method answers 405, and HEAD requests use GET routes. In middleware, `next()` gives a Response even for a route that returns a string, so middleware can change its headers.
