# The router

```lua
local worker = require('worker')
local Router = require('worker.router')
local router = Router.new()

router:use(function(request, route, next) -- middleware, run in order before the routes
	if not request.headers:get('authorization') then
		return worker.Response.text('Unauthorized', { status = 401 })
	end
	return next()
end)
router:use('/admin', requireAdmin)     -- only for /admin and the paths under it ('/admin/*' is the same)
router:get('/users/:id', function(request, route)
	-- route.params.id, route.query (the query parameters), route.env, route.ctx,
	-- route.path (the path) and route.url (a URL object)
end)
router:post('/users', handler)         -- also head, put, patch, delete, options, query, any and on(method, ...)
router:get('/static/*', handler)       -- route.params['*'] is the rest of the path
router:notFound(handler)

return router                          -- or { fetch = router.fetch, ... }
```

Routes are tried in the order you add them.

- A path that matches a route, but only for another method, gets a 405, with the methods that do match in its `Allow` header.
- `HEAD` requests use `GET` routes unless a `HEAD` route matches first.
- A path that matches nothing gets a 404, or your `notFound` handler.
- In middleware, `next()` returns a Response even when the route returned a string, so middleware can always change its headers.

## Paths

Empty segments and a trailing slash are ignored, so `//admin//stats/` reaches the route for `/admin/stats`.

`route.path` and `route.url` hold that cleaned-up path, and a middleware's prefix is matched against it, so middleware sees the same path the routes do. `request.url` is the URL as it was sent. Don't decide who may pass from it.

A route's own segments are compared exactly as sent, with no decoding. Parameter values are decoded, once:

| Request | Route | Result |
| --- | --- | --- |
| `/Admin` | `/admin` | no match |
| `/%61dmin` | `/admin` | no match |
| `/%61dmin/settings` | `/:section/settings` | `route.params.section` is `admin` |
| `/a%2Fb` | `/:name` | `route.params.name` is `a/b`: an encoded slash stays in its segment |
| `/static/a//b/` | `/static/*` | `route.params['*']` is `a//b/`: only a wildcard keeps empty segments and a trailing slash |

## Guarding paths

To guard part of the site, give the middleware a prefix instead of checking the path yourself:

```lua
router:use('/admin', requireAdmin)
router:use('/tenants/:id/billing', requireOwner) -- :id is any one segment
```

A prefix ends at the end of a segment, so `/admin` covers `/admin/users` but not `/administrator`.

Most ways around a guard in other routers come down to the guard and the routes reading a path differently. So a prefix is checked against the path both as it was sent and decoded: `/%61dmin/settings` and `/admin%2Fsettings` both run the `/admin` middleware.

### Decoded values

A parameter or wildcard is decoded, so it can hold a `/`, a `\` or a `..` that wasn't a segment of the path. `/files/x%2F..%2F..%2Fadmin` gives `/files/*` the value `x/../../admin`.

A handler might build a URL or file path from that, and it could resolve to somewhere under a guarded prefix. So when a path decodes to one with a `.` or `..` segment or a backslash, every prefix's middleware runs for it.

You still need to check a value like that before using it as a file name, a storage key or part of a URL. If you build a URL from one, compare its origin, as [examples/custom-req](../examples/custom-req) does.

### Your own checks

None of the above applies to a path check you write yourself: it sees only what you give it. Where a route has parameters, read `route.params` rather than the path.
