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
router:use('/admin', requireAdmin)     -- middleware for /admin and the paths under it only ('/admin/*' is the same)
router:get('/users/:id', function(request, route)
	-- route.params.id, route.query (the query parameters), route.env, route.ctx,
	-- route.path (the path) and route.url (a URL object)
end)
router:post('/users', handler)         -- also put, patch, delete, options and any
router:get('/static/*', handler)       -- route.params['*'] is the rest of the path, as it is
router:notFound(handler)

return router                          -- or { fetch = router.fetch, ... }
```

Routes are tried in order. A path that matches with another method answers 405, and HEAD requests use GET routes. In middleware, `next()` gives a Response even for a route that returns a string, so middleware can change its headers.

## Paths

Routes match a path without its empty segments or a trailing slash, so `//admin//stats/` reaches the route for `/admin/stats`. `route.path` and `route.url` hold that same path, and a middleware's prefix is matched against it, so middleware sees the path the routes see. `request.url` is the URL as it was sent, so don't decide who may pass from it. Only a wildcard keeps the path's spelling: `route.params['*']` for `/static/a//b/` is `a//b/`.

A route's own segments are compared as they are sent, so `/%61dmin` and `/Admin` match no route for `/admin`, and an encoded slash, `%2F`, is part of its segment. A parameter's value is decoded once, though: `/%61dmin/settings` matches `/:section/settings` with `route.params.section` as `admin`.

## Guarding paths

Give the middleware that guards a part of the site a prefix, rather than checking the path yourself:

```lua
router:use('/admin', requireAdmin)
router:use('/tenants/:id/billing', requireOwner) -- :id is any one segment
```

A prefix ends at a segment's end, so `/admin` doesn't cover `/administrator`. It covers the path both as it was sent and decoded, as the ways around a guard in other routers have mostly been a path that the guard and the routes read differently: `/%61dmin/settings` and `/admin%2Fsettings` both run the `/admin` middleware here.

A parameter or a wildcard is decoded, so it can hold a `/`, a `\` or a `..` that the path didn't have as segments: `/files/x%2F..%2F..%2Fadmin` gives `/files/*` the value `x/../../admin`. Because a handler might make a URL or a file path of that, every prefix's middleware runs for a path that decodes to one with a `.` or `..` segment or a backslash. Still check such a value before using it as a file name, a storage key or part of a URL, and compare the origin of a URL you build from one, as [examples/custom-req](../examples/custom-req) does.

A check of your own sees only what you give it. Read `route.params` rather than the path where a route has parameters, and remember that nothing above applies to it.
