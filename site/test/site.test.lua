local pages = require('pages')
local test = require('worker.test')

local describe, it, expect = test.describe, test.it, test.expect

-- The examples the build copied into the assets, by slug
local function examples()
	local bySlug = {}
	for _, example in ipairs(test.env.ASSETS:fetch('http://localhost/examples/index.json'):json()) do
		bySlug[example.slug] = example
	end
	return bySlug
end

-- Every link to a docs page or an example goes to one that exists
local function expectLinksExist(body, bySlug)
	for slug in body:gmatch('href="/docs/([%w%-]+)') do
		expect(pages.bySlug[slug]).never:toBeNil()
	end
	for slug in body:gmatch('href="/examples/([%w%-]+)["#]') do
		expect(bySlug[slug]).never:toBeNil()
	end
end

describe('the site', function()
	it('serves the home page', function()
		local response = test.fetch('/')
		expect(response.status):toBe(200)
		expect(response.headers:get('content-type')):toMatch('^text/html')
		expect(response:text()):toContain('<h1>Write Cloudflare Workers in Lua.</h1>')
	end)

	it('gives each page a share image at an absolute URL', function()
		local image = '<meta property="og:image" content="http://localhost/og.png">'
		expect(test.fetch('/'):text()):toContain(image)
		expect(test.fetch('/docs/getting-started'):text()):toContain(image)
		expect(test.fetch('/elsewhere'):text()):toContain(image)
	end)

	it('renders every docs page from its Markdown', function()
		local bySlug = examples()
		for _, page in ipairs(pages.list) do
			local response = test.fetch('/docs/' .. page.slug)
			expect(response.status):toBe(200)
			local body = response:text()
			expect(body):toContain('<a href="/docs/' .. page.slug .. '" aria-current="page">')
			expectLinksExist(body, bySlug)
		end
	end)

	it('links each page to the next', function()
		local body = test.fetch('/docs/getting-started'):text()
		expect(body).never:toContain('<span>Previous</span>')
		expect(body):toContain('<a class="next" href="/docs/handlers"><span>Next</span>Handlers and exports</a>')
	end)

	it('redirects /docs to the first page', function()
		local response = test.fetch('/docs')
		expect(response.status):toBe(302)
		expect(response.headers:get('location')):toBe('http://localhost/docs/getting-started')
	end)

	it('lists the examples, and renders each from its README and its source', function()
		local bySlug = examples()
		local list = test.fetch('/examples'):text()
		expect(bySlug.kv).never:toBeNil()
		for slug in pairs(bySlug) do
			expect(list):toContain('<a href="/examples/' .. slug .. '">')
			local response = test.fetch('/examples/' .. slug)
			expect(response.status):toBe(200)
			local body = response:text()
			expect(body):toContain('<a href="/examples/' .. slug .. '" aria-current="page">')
			expect(body):toContain('<h3 id="srcmainlua">')
			expectLinksExist(body, bySlug)
		end
		expect(test.fetch('/examples/kv'):text()):toContain('Notes stored in')
	end)

	it('names one canonical URL for a page, however it is reached', function()
		local link = '<link rel="canonical" href="https://workers-lua.jross.dev%s">'
		for _, path in ipairs({ '/', '/docs/getting-started', '/examples' }) do
			expect(test.fetch(path .. '?ref=elsewhere'):text()):toContain(link:format(path))
		end
		expect(test.fetch('/docs/nope'):text()).never:toContain('rel="canonical"')
	end)

	it('names the Markdown of a page as its alternate', function()
		local link = '<link rel="alternate" type="text/markdown" href="http://localhost%s">'
		expect(test.fetch('/docs/testing'):text()):toContain(link:format('/docs/testing.md'))
		expect(test.fetch('/examples/kv'):text()):toContain(link:format('/examples/kv/README.md'))
		expect(test.fetch('/'):text()).never:toContain('rel="alternate"')
		expect(test.env.ASSETS:fetch('http://localhost/examples/kv/README.md').status):toBe(200)
	end)

	it('answers 404 for a page that is not in the docs or the examples', function()
		expect(test.fetch('/docs/nope').status):toBe(404)
		expect(test.fetch('/examples/nope').status):toBe(404)
		expect(test.fetch('/elsewhere').status):toBe(404)
	end)

	it('asks search engines not to index previews', function()
		expect(test.fetch('/').headers:get('x-robots-tag')):toBeNil()
		test.env.ENVIRONMENT = 'preview'
		local ok, err = pcall(function()
			expect(test.fetch('/').headers:get('x-robots-tag')):toBe('noindex')
			expect(test.fetch('/docs/nope').headers:get('x-robots-tag')):toBe('noindex')
		end)
		test.env.ENVIRONMENT = 'production'
		assert(ok, err)
	end)
end)
