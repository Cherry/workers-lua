-- Run with npx workers-lua test, which applies migrations/ to the local database first
local test = require('worker.test')
local describe, it, expect = test.describe, test.it, test.expect

local function create(slug)
	local body = string.format('{"slug":"%s","title":"About %s","body":"Text"}', slug, slug)
	return test.fetch('/posts', { method = 'POST', body = body, headers = { ['content-type'] = 'application/json' } })
end

describe('posts', function()
	it('creates a post and lists it', function()
		expect(create('first').status):toBe(201)
		local slugs = {}
		for _, post in ipairs(test.fetch('/posts'):json().posts) do
			slugs[#slugs + 1] = post.slug
		end
		expect(slugs):toContain('first')
	end)

	it('refuses a slug that is taken', function()
		create('taken')
		expect(create('taken').status):toBe(409)
	end)

	it('reads the table the migration made', function()
		create('counted')
		local row = test.env.DB:prepare('SELECT COUNT(*) AS count FROM posts WHERE slug = ?'):bind('counted'):first()
		expect(row.count):toBe(1)
	end)
end)
