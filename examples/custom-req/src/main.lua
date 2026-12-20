-- Working with Request and Response objects: reading them, building new ones from old, cloning bodies, and redirects
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local Request = js.global.Request
local URL = js.global.URL
local router = Router.new()

-- Routes may return a plain table, which this turns into JSON, as a Rust Worker would with its own IntoResponse type
router:use(function(_, _, next)
	local result = next()
	if type(result) == 'table' then
		return Response.json(result)
	end
	return result
end)

-- A string is a 200 text/plain response
router:get('/', function()
	return 'Hello, World!'
end)

-- Everything a request carries: method, URL parts, headers and body
router:any('/inspect', function(request, route)
	local headers = {}
	-- Headers iterate with pairs, with lowercase names
	for name, value in pairs(request.headers) do
		headers[name] = value
	end
	local url = route.url
	return {
		method = request.method,
		path = url.pathname,
		query = route.query,
		headers = headers,
		body = request.body and request:text() or js.null,
	}
end)

-- Sends the request on to UPSTREAM with a new URL and an extra header, keeping its method, headers and body
router:any('/forward/*', function(request, route)
	local base = js.new(URL, route.env.UPSTREAM)
	local target = js.new(URL, route.params['*'] .. route.url.search, base)
	-- the rest of the path may be a URL of its own (/forward/https://elsewhere), which would replace UPSTREAM
	if target.origin ~= base.origin then
		return Response.text('Refusing to forward off-site', { status = 400 })
	end
	-- new Request(url, request) copies the request; unlike the incoming one, its headers can be changed
	local outgoing = js.new(Request, target.href, request)
	outgoing.headers:set('x-forwarded-host', route.url.host)
	outgoing.headers:delete('cookie')

	local upstream = worker.fetch(outgoing)
	-- likewise a fetched response's headers are immutable, so this copies it before changing them
	local response = Response.new(upstream.body, upstream)
	response.headers:delete('server')
	response.headers:set('x-proxied', 'true')
	return response
end)

-- A body can be read once; clone() gives a second copy, here so the size can be measured as the original is stored
router:post('/clone', function(request)
	local copy = request:clone()
	local text = request:text()
	local bytes = copy:arrayBuffer()
	return { characters = utf8.len(text), bytes = bytes.byteLength }
end)

-- Status text, repeated headers and a cookie, which a header table can't hold more than one of
router:get('/teapot', function()
	local response = Response.text("I'm a teapot", { status = 418, statusText = "I'm a teapot" })
	response.headers:append('set-cookie', worker.cookies.serialize('flavour', 'earl grey', { path = '/' }))
	response.headers:append('set-cookie', worker.cookies.serialize('sugar', '2', { path = '/' }))
	return response
end)

-- GET /go?to=/docs redirects within this site only, resolving the target against the request's URL
router:get('/go', function(request, route)
	local target = js.new(URL, route.query.to or '/', request.url)
	if target.origin ~= route.url.origin then
		return Response.text('Refusing to redirect off-site', { status = 400 })
	end
	return Response.redirect(target.href, 302)
end)

return router
