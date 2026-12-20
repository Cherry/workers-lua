-- The workers-lua website. Files in public/ are served before the Worker runs; it renders the home page and the
-- docs, whose Markdown is copied into public/docs/ by the build and read here through the assets binding.
local Router = require('worker.router')
local docs = require('docs')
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

router:get('/docs/:slug', function(request, route)
	local entry = pages.bySlug[route.params.slug]
	if not entry then
		return notFound(request, route)
	end
	local origin = route.url.origin
	local url = origin .. '/docs/' .. entry.slug
	if not rendered[url] then
		local response = route.env.ASSETS:fetch(url .. '.md')
		if not response.ok then
			error('docs/' .. entry.slug .. '.md is missing from the assets: run the build, which copies it')
		end
		rendered[url] = docs.page(entry, markdown.render(response:text()), origin)
	end
	return page(route, rendered[url])
end)

router:notFound(notFound)

return router
