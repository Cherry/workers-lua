-- The workers-lua website. Files in public/ are served before the Worker runs; it renders the home page, the docs and
-- the examples. The build copies the docs' Markdown and the examples into public/, read here through the assets binding.
local Router = require('worker.router')
local docs = require('docs')
local examples = require('examples')
local home = require('home')
local layout = require('layout')
local markdown = require('markdown')
local pages = require('pages')
local worker = require('worker')

local Response = worker.Response
local router = Router.new()

local HEADERS = {
	['cache-control'] = 'public, max-age=300',
	['content-security-policy'] = "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; "
		.. "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	['referrer-policy'] = 'strict-origin-when-cross-origin',
	['x-content-type-options'] = 'nosniff',
}

-- Previews serve the same pages as the real site, so search engines shouldn't list them as well
local PREVIEW_HEADERS = { ['x-robots-tag'] = 'noindex' }
for name, value in pairs(HEADERS) do
	PREVIEW_HEADERS[name] = value
end

local function page(route, body, status)
	local headers = HEADERS
	if route.env.ENVIRONMENT == 'preview' then
		headers = PREVIEW_HEADERS
	end
	return Response.html(body, { status = status or 200, headers = headers })
end

-- Pages are rendered once per isolate: the Markdown is deployed with the Worker, so it can't change under it.
-- They're kept by URL, because a page names its origin and one isolate can answer on several hostnames.
local rendered = {}

router:get('/', function(_, route)
	local origin = route.url.origin
	rendered[origin] = rendered[origin] or home.page(origin)
	return page(route, rendered[origin])
end)

router:get('/docs', function(_, route)
	return Response.redirect(route.url.origin .. '/docs/' .. pages.list[1].slug, 302)
end)

local function notFound(_, route)
	local body =
		'<main class="wrap missing"><h1>Not found</h1><p>There’s no page here. Try <a href="/docs/getting-started">the docs</a>.</p></main>'
	return page(route, layout.page({ title = 'Not found', body = body, origin = route.url.origin }), 404)
end

-- A function that gives the text of a file the build copied into the assets, from its path
local function reader(route)
	return function(path)
		local response = route.env.ASSETS:fetch(route.url.origin .. path)
		if not response.ok then
			error(path .. ' is missing from the assets: run the build, which copies it')
		end
		return response:text()
	end
end

router:get('/docs/:slug', function(request, route)
	local entry = pages.bySlug[route.params.slug]
	if not entry then
		return notFound(request, route)
	end
	local origin = route.url.origin
	local url = origin .. entry.href
	if not rendered[url] then
		rendered[url] = docs.page(entry, markdown.render(reader(route)(entry.href .. '.md')), origin)
	end
	return page(route, rendered[url])
end)

router:get('/examples', function(_, route)
	local origin = route.url.origin
	local url = origin .. '/examples'
	rendered[url] = rendered[url] or examples.list(reader(route), origin)
	return page(route, rendered[url])
end)

router:get('/examples/:slug', function(request, route)
	local read = reader(route)
	local example = examples.index(read).bySlug[route.params.slug]
	if not example then
		return notFound(request, route)
	end
	local origin = route.url.origin
	local url = origin .. example.href
	rendered[url] = rendered[url] or examples.page(example, read, origin)
	return page(route, rendered[url])
end)

router:notFound(notFound)

return router
