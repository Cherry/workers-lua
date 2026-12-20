-- Run with npx workers-lua test: inside the Worker, in workerd, with the ADMIN_TOKEN variable from wrangler.jsonc
local test = require('worker.test')
local describe, it, expect = test.describe, test.it, test.expect

local function post(path, body)
	return test.fetch(path, { method = 'POST', body = body, headers = { ['content-type'] = 'application/json' } })
end

describe('users', function()
	it('creates a user and reads it back', function()
		local created = post('/users', '{"name":"Ada"}')
		expect(created.status):toBe(201)
		local user = created:json()
		expect(created.headers:get('location')):toBe('/users/' .. user.id)
		expect(test.fetch('/users/' .. user.id):json()):toEqual({ id = user.id, name = 'Ada' })
	end)

	it('rejects a body without a name', function()
		local response = post('/users', '{}')
		expect(response.status):toBe(422)
		expect(response:json().error):toMatch('name')
	end)

	it('rejects a body that is not JSON', function()
		expect(post('/users', 'not json').status):toBe(400)
	end)
end)

describe('admin', function()
	it('needs the token', function()
		expect(test.fetch('/admin/stats').status):toBe(401)
	end)

	it('accepts the token from the env', function()
		local response = test.fetch('/admin/stats', { headers = { authorization = 'Bearer ' .. test.env.ADMIN_TOKEN } })
		expect(response.status):toBe(200)
	end)
end)

it('turns an error into a JSON 500', function()
	local response = test.fetch('/boom')
	expect(response.status):toBe(500)
	expect(response:json()):toEqual({ error = 'Internal Server Error' })
end)
