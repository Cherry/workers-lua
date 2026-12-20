local test = require('worker.test')
local describe, it, expect = test.describe, test.it, test.expect

local order = {}

local function deepMismatch()
	expect({ a = 1, list = { 1, 2 } }):toEqual({ a = 1, list = { 1, 3 } })
end

describe('api', function()
	test.beforeEach(function()
		order[#order + 1] = 'before'
	end)
	test.afterEach(function()
		order[#order + 1] = 'after'
	end)

	it('turns a string result into a Response', function()
		local response = test.fetch('/hello/ada')
		expect(response.status):toBe(200)
		expect(response:text()):toBe('Hello, ada!')
	end)

	it('compares JavaScript values by content', function()
		local response = test.fetch('/nowhere')
		expect(response.status):toBe(404)
		expect(response:json()):toEqual({ path = 'http://localhost/nowhere' })
	end)

	it('reaches the bindings', function()
		test.env.STORE:put('key', 'value')
		expect(test.env.STORE:get('key')):toBe('value')
		expect(test.env.STORE:get('missing')):toBeNil()
	end)

	it('ran the hooks around each test', function()
		expect(order):toEqual({ 'before', 'after', 'before', 'after', 'before', 'after', 'before' })
	end)

	it('fails a deep mismatch', function()
		deepMismatch()
	end)

	it('fails a raised error', function()
		local missing
		return missing.field
	end)

	it('fails a negated matcher', function()
		expect('abc').never:toContain('b')
	end)

	it('fails the wrong error', function()
		expect(function()
			error('boom')
		end):toThrow('bang')
	end)
end)
