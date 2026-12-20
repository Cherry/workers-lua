local test = require('worker.test')
local toml = require('npm:smol-toml')

local describe, it, expect = test.describe, test.it, test.expect

describe('packages', function()
	it('are required by the Worker', function()
		local response = test.fetch('/', { method = 'POST', body = 'title = "Config"\n[owner]\nname = "ada"' })
		expect(response:json()):toEqual({ title = 'Config', heard = 'ADA', later = 'DONE' })
	end)

	it('are required by a test', function()
		expect(toml.stringify({ port = 8080 })):toBe('port = 8080\n')
	end)
end)
