local test = require('worker.test')
local greet = require('greet')

test.it('greets by name', function()
	test.expect(greet('Hi', 'ada')):toBe('Hi, ada!')
end)
