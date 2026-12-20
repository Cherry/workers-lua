-- Run with npx workers-lua test: inside the Worker, in workerd, with the NOTES namespace from wrangler.jsonc
local test = require('worker.test')
local describe, it, expect = test.describe, test.it, test.expect

describe('notes', function()
	it('stores a note with its author', function()
		local put = test.fetch('/notes/greeting', { method = 'PUT', body = 'hello', headers = { ['x-author'] = 'ada' } })
		expect(put.status):toBe(204)

		local response = test.fetch('/notes/greeting')
		expect(response:text()):toBe('hello')
		expect(response.headers:get('x-author')):toBe('ada')
	end)

	it('reads the binding the handler wrote', function()
		test.fetch('/notes/direct', { method = 'PUT', body = 'from a request' })
		expect(test.env.NOTES:get('direct')):toBe('from a request')
	end)

	it('rejects a TTL under a minute', function()
		local response = test.fetch('/notes/brief', { method = 'PUT', body = 'gone soon', headers = { ['x-ttl'] = '5' } })
		expect(response.status):toBe(400)
		expect(test.env.NOTES:get('brief')):toBeNil()
	end)

	it('lists keys by prefix', function()
		test.env.NOTES:put('list/a', 'one')
		test.env.NOTES:put('list/b', 'two')
		local body = test.fetch('/notes?prefix=list/'):json()
		expect(#body.keys):toBe(2)
		expect(body.keys[1].name):toBe('list/a')
		expect(body.complete):toBe(true)
	end)
end)

describe('settings', function()
	it('falls back to defaults', function()
		expect(test.fetch('/settings'):json()):toEqual({ theme = 'light', fontSize = 14 })
	end)

	it('validates the theme', function()
		local response = test.fetch('/settings', { method = 'PUT', body = '{"fontSize":16}' })
		expect(response.status):toBe(422)
		expect(response:text()):toContain('theme')
	end)
end)
