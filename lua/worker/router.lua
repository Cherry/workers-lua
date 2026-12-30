-- A request router: match a method and path pattern to a handler.
--
--   local router = Router.new()
--   router:get('/hello/:name', function(request, route)
--     return Response.text('Hello, ' .. route.params.name)
--   end)
--   return router -- or { fetch = router.fetch }
--
-- Patterns are split on '/'. A ':name' segment matches any one segment and a '*' at the end matches the rest of the
-- path, both captured in route.params ('*' as params['*']). Handlers get the request and a route table with params,
-- query (the query parameters), env, ctx, path and url (a URL object), and return a Response.
--
-- Routes match a path without its empty segments or a trailing slash, so '//a/b/' is '/a/b'. route.path and route.url
-- hold that path, for middleware to decide on the same path the routes match; request.url has it as it was sent.
local js = require('js')
local worker = require('worker')

local URL = js.global.URL

local Router = {}
Router.__index = Router

local find = string.find
local sub = string.sub
local EMPTY = {}

-- The non-empty segments of a path, so '/a//b/' is the same path as '/a/b'
local function split(path)
	local segments = {}
	local start = 1
	local length = #path
	while start <= length do
		local slash = find(path, '/', start, true)
		local stop = slash and slash - 1 or length
		if stop >= start then
			segments[#segments + 1] = sub(path, start, stop)
		end
		start = stop + 2
	end
	return segments
end

local function decode(segment)
	if not find(segment, '%', 1, true) then
		return segment
	end
	return (segment:gsub('%%(%x%x)', function(hex)
		return string.char(tonumber(hex, 16))
	end))
end

-- The rest of a path after its first count segments, as it is: a wildcard keeps a // or trailing / it holds
local function rest(path, count)
	local at = 1
	for _ = 1, count do
		local _, stop = find(path, '^/*[^/]*', at)
		at = stop + 1
	end
	if sub(path, at, at) == '/' then
		at = at + 1
	end
	return sub(path, at)
end

-- A route's parameters for a path's segments, or nil when it doesn't match
local function match(route, segments, path)
	local literals = route.literals
	local count = #literals
	if route.wildcard then
		if #segments < count then
			return nil
		end
	elseif #segments ~= count then
		return nil
	end
	local params = {}
	local names = route.names
	for i = 1, count do
		local literal = literals[i]
		if literal then
			if segments[i] ~= literal then
				return nil
			end
		else
			params[names[i]] = decode(segments[i])
		end
	end
	if route.wildcard then
		params['*'] = decode(rest(path, count))
	end
	return params
end

-- Whether a path's segments start with a middleware prefix's, where false stands for any one segment
local function under(literals, segments)
	if #segments < #literals then
		return false
	end
	for i = 1, #literals do
		local literal = literals[i]
		if literal and literal ~= segments[i] then
			return false
		end
	end
	return true
end

-- Whether a decoded path has a dot segment or a backslash: a URL or file path a handler builds from it may resolve to
-- a path under any prefix, so every prefix's middleware runs for it
local function relative(path)
	return find(path, '\\', 1, true) or find(path, '/%.%.?/') or find(path, '/%.%.?$')
end

local function allows(route, method)
	local wanted = route.method
	-- HEAD is GET without the body, which the runtime drops
	return wanted == '*' or wanted == method or (method == 'HEAD' and wanted == 'GET')
end

-- The methods of the routes that match a path, for a 405's Allow header
local function methods(routes, segments, path)
	local names, seen = {}, {}
	local function add(name)
		if not seen[name] then
			seen[name] = true
			names[#names + 1] = name
		end
	end
	for _, route in ipairs(routes) do
		if match(route, segments, path) then
			add(route.method)
			if route.method == 'GET' then
				add('HEAD')
			end
		end
	end
	return table.concat(names, ', ')
end

-- route.url and route.query are made when first read, since most handlers use neither, and so is an empty params
local RouteMeta = {
	__index = function(route, key)
		local value
		if key == 'url' then
			value = js.new(URL, route.href)
		elseif key == 'query' then
			value = worker.query(route.href)
		elseif key == 'params' then
			value = {}
		else
			return nil
		end
		rawset(route, key, value)
		return value
	end,
}

function Router.new()
	local router = setmetatable({ routes = {}, static = {}, dynamic = {}, middleware = {} }, Router)
	-- a plain function, so the router can be the module's exports or its fetch handler
	router.fetch = function(request, env, ctx)
		return router:handle(request, env, ctx)
	end
	return router
end

-- Adds a route for a method ('*' for any) and returns the router, so routes can be chained
function Router:on(method, pattern, handler)
	local segments = split(pattern)
	local route = { method = method:upper(), handler = handler, index = #self.routes + 1, literals = {}, names = {} }
	for i, part in ipairs(segments) do
		if part == '*' and i == #segments then
			route.wildcard = true
		elseif sub(part, 1, 1) == ':' then
			route.literals[i] = false
			route.names[i] = sub(part, 2)
		else
			route.literals[i] = part
		end
	end
	self.routes[#self.routes + 1] = route
	-- a route without parameters is found by its path, rather than tried in turn
	if route.wildcard or next(route.names) then
		self.dynamic[#self.dynamic + 1] = route
	else
		local path = '/' .. table.concat(segments, '/')
		local list = self.static[path]
		if not list then
			list = {}
			self.static[path] = list
		end
		list[#list + 1] = route
	end
	return self
end

for _, method in ipairs({ 'get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'query' }) do
	Router[method] = function(self, pattern, handler)
		return self:on(method, pattern, handler)
	end
end

function Router:any(pattern, handler)
	return self:on('*', pattern, handler)
end

-- Runs fn(request, route, next) before the routes: return next() to continue, or a Response to answer early.
-- next() gives a Response, even for a route that returns a string. With a prefix, as in router:use('/admin', fn), it
-- runs only for that path and the paths under it, however they're percent-encoded. The prefix is a pattern as a
-- route's is: ':name' is any one segment, and '/admin/*' is the same prefix as '/admin'. It also runs for any path
-- that decodes to one with a '..' or '.' segment or a backslash, which could be resolved to a path under the prefix.
function Router:use(prefix, fn)
	if fn == nil then
		self.middleware[#self.middleware + 1] = prefix
		return self
	end
	local literals = split(prefix)
	if literals[#literals] == '*' then
		literals[#literals] = nil
	end
	for i, part in ipairs(literals) do
		if sub(part, 1, 1) == ':' then
			literals[i] = false
		end
	end
	if #literals == 0 then
		self.middleware[#self.middleware + 1] = fn
		return self
	end
	self.middleware[#self.middleware + 1] = function(request, route, next)
		local path = route.path
		local covered = under(literals, split(path))
		if not covered then
			-- decoded too, as parameters are: /%61dmin/x and /admin%2Fx reach a handler as admin through /:section/x or /*
			local decoded = decode(path)
			covered = (decoded ~= path and under(literals, split(decoded))) or relative(decoded)
		end
		if covered then
			return fn(request, route, next)
		end
		return next()
	end
	return self
end

-- Answers requests no route matches
function Router:notFound(handler)
	self.fallback = handler
	return self
end

-- The first route, in the order they were added, that matches the path and the method
function Router:dispatch(request, route)
	local method = request.method
	local path = route.path
	local allowed = false
	local found
	local foundIndex = math.huge
	local candidates = self.static[path] or EMPTY
	local segments
	-- a wildcard captures the rest of the path as it was sent
	local sent = route.rawPath or path
	for i = 1, #candidates do
		local candidate = candidates[i]
		allowed = true
		if allows(candidate, method) then
			found = candidate
			foundIndex = candidate.index
			break
		end
	end
	-- dynamic routes added before the static match still come first
	local dynamic = self.dynamic
	for i = 1, #dynamic do
		local candidate = dynamic[i]
		if candidate.index > foundIndex then
			break
		end
		-- a static match already precludes 405, so skip earlier dynamic routes whose method can't match
		if not (found and not allows(candidate, method)) then
			segments = segments or split(path)
			local params = match(candidate, segments, sent)
			if params then
				allowed = true
				if allows(candidate, method) then
					route.params = params
					return candidate.handler(request, route)
				end
			end
		end
	end
	if found then
		return found.handler(request, route)
	end
	if allowed then
		local allow = methods(self.routes, segments or split(path), sent)
		return worker.Response.text('Method Not Allowed', { status = 405, headers = { allow = allow } })
	end
	if self.fallback then
		return self.fallback(request, route)
	end
	return worker.Response.text('Not Found', { status = 404 })
end

-- The path of an absolute URL, between its host and its query or fragment, and where it starts and ends
local function pathOf(href)
	local authority = find(href, '://', 1, true)
	if not authority then
		return '/'
	end
	local from = authority + 3
	local start = find(href, '/', from, true)
	local query = find(href, '?', from, true)
	local hash = find(href, '#', from, true)
	if not start or (query and query < start) or (hash and hash < start) then
		return '/'
	end
	local stop = #href
	if query and query - 1 < stop then
		stop = query - 1
	end
	if hash and hash - 1 < stop then
		stop = hash - 1
	end
	return sub(href, start, stop), start, stop
end

function Router:handle(request, env, ctx)
	local href = request.url
	local path, start, stop = pathOf(href)
	local rawPath
	if path ~= '/' and (find(path, '//', 1, true) or sub(path, -1) == '/') then
		-- middleware must see the path the routes match: a check of '/admin' would otherwise miss '//admin'
		rawPath = path
		path = '/' .. table.concat(split(path), '/')
		href = sub(href, 1, start - 1) .. path .. sub(href, stop + 1)
	end
	local route = setmetatable({ env = env, ctx = ctx, href = href, path = path, rawPath = rawPath }, RouteMeta)
	local middleware = self.middleware
	if #middleware == 0 then
		return self:dispatch(request, route)
	end
	local index = 0
	local function nextHandler()
		index = index + 1
		local fn = middleware[index]
		if fn then
			return fn(request, route, nextHandler)
		end
		local response = self:dispatch(request, route)
		-- as the runtime would answer it, so middleware can always change what next() gives it
		if type(response) == 'string' then
			return worker.Response.text(response)
		end
		return response
	end
	return nextHandler()
end

return Router
