local pages = require('pages')
local test = require('worker.test')

local describe, it, expect = test.describe, test.it, test.expect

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
		for _, page in ipairs(pages.list) do
			local response = test.fetch('/docs/' .. page.slug)
			expect(response.status):toBe(200)
			local body = response:text()
			expect(body):toContain('<a href="/docs/' .. page.slug .. '" aria-current="page">')
			-- every link between docs pages goes to a page that exists
			for slug in body:gmatch('href="/docs/([%w%-]+)') do
				expect(pages.bySlug[slug]).never:toBeNil()
			end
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

	it('answers 404 for a page that is not in the docs', function()
		expect(test.fetch('/docs/nope').status):toBe(404)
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
