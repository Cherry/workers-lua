-- Tests for a Lua Worker, which workers-lua test runs inside the Worker, in workerd, with its wrangler config's bindings.
--
--   local test = require('worker.test')
--   local describe, it, expect = test.describe, test.it, test.expect
--
--   describe('the API', function()
--     it('greets', function()
--       local response = test.fetch('/hello/ada')
--       expect(response.status):toBe(200)
--       expect(response:json()):toEqual({ greeting = 'Hello, ada!' })
--     end)
--   end)
--
-- Only workers-lua test builds this module into a Worker.
local js = require('js')
local worker = require('worker')

local test = {}

-- The describe block tests and hooks are registered in; each file has its own top level
local current = { names = {}, beforeEach = {}, afterEach = {} }
local tests = {}
-- The test file being loaded
local file
local exports

-- Groups tests under a name, with the hooks registered inside it
function test.describe(name, fn)
	local parent = current
	local names = table.move(parent.names, 1, #parent.names, 1, {})
	names[#names + 1] = name
	current = { names = names, parent = parent, beforeEach = {}, afterEach = {} }
	local ok, err = pcall(fn)
	current = parent
	if not ok then
		error(err, 0)
	end
end

function test.it(name, fn)
	local names = table.move(current.names, 1, #current.names, 1, {})
	names[#names + 1] = name
	tests[#tests + 1] = { name = table.concat(names, ' > '), fn = fn, scope = current, file = file }
end

-- Runs fn before each test in the enclosing describe, or in the file at its top level
function test.beforeEach(fn)
	current.beforeEach[#current.beforeEach + 1] = fn
end

function test.afterEach(fn)
	current.afterEach[#current.afterEach + 1] = fn
end

-- Calls the Worker's fetch handler with a request: a path ('/users/1') is on http://localhost. A string the handler
-- returns becomes a Response, as the runtime makes it.
function test.fetch(input, init)
	if type(input) == 'string' and input:sub(1, 1) == '/' then
		input = 'http://localhost' .. input
	end
	local handler = exports and exports.fetch
	if type(handler) ~= 'function' then
		error('the main module has no fetch handler', 2)
	end
	local response = handler(js.new(js.global.Request, input, init), test.env, test.ctx)
	if type(response) == 'string' then
		return worker.Response.text(response)
	end
	return response
end

-- A value as a test failure shows it
local function inspect(value, depth)
	if type(value) == 'string' then
		return string.format('%q', value)
	end
	if type(value) ~= 'table' then
		return tostring(value)
	end
	if depth > 2 then
		return '{...}'
	end
	local parts = {}
	local length = #value
	for i = 1, length do
		parts[#parts + 1] = inspect(value[i], depth + 1)
	end
	local keys = {}
	for key in pairs(value) do
		if math.type(key) ~= 'integer' or key < 1 or key > length then
			keys[#keys + 1] = key
		end
	end
	table.sort(keys, function(a, b)
		return tostring(a) < tostring(b)
	end)
	for _, key in ipairs(keys) do
		local name = type(key) == 'string' and key:match('^[%a_][%w_]*$') or '[' .. inspect(key, depth + 1) .. ']'
		parts[#parts + 1] = name .. ' = ' .. inspect(value[key], depth + 1)
	end
	if #parts == 0 then
		return '{}'
	end
	return '{ ' .. table.concat(parts, ', ') .. ' }'
end

-- JavaScript arrays and plain objects compare by their contents, as tables
local function plain(value)
	if js.isvalue(value) then
		return js.tolua(value)
	end
	return value
end

local function equal(a, b)
	a, b = plain(a), plain(b)
	if a == b then
		return true
	end
	if type(a) ~= 'table' or type(b) ~= 'table' then
		return false
	end
	for key, value in pairs(a) do
		if not equal(value, b[key]) then
			return false
		end
	end
	for key in pairs(b) do
		if a[key] == nil then
			return false
		end
	end
	return true
end

local Expectation = {}
Expectation.__index = Expectation

-- An expectation about a value: expect(x):toBe(1), or expect(x).never:toBe(1)
function test.expect(value)
	local expectation = setmetatable({ value = value, negated = false }, Expectation)
	expectation.never = setmetatable({ value = value, negated = true }, Expectation)
	return expectation
end

-- Raises a failure where the test called the matcher, unless pass agrees with the expectation
local function check(self, pass, what, expected)
	if pass ~= self.negated then
		return
	end
	local message = 'expected ' .. inspect(self.value, 0) .. (self.negated and ' not ' or ' ') .. what
	if expected ~= nil then
		message = message .. ' ' .. inspect(expected, 0)
	end
	error(message, 3)
end

function Expectation:toBe(expected)
	check(self, self.value == expected, 'to be', expected)
end

-- Compares tables, and JavaScript arrays and objects, by their contents
function Expectation:toEqual(expected)
	check(self, equal(self.value, expected), 'to equal', expected)
end

function Expectation:toBeNil()
	check(self, self.value == nil, 'to be nil')
end

function Expectation:toBeTruthy()
	check(self, not not self.value, 'to be truthy')
end

-- A substring of a string, or an element of a table or JavaScript array
function Expectation:toContain(item)
	local found = false
	if type(self.value) == 'string' then
		found = self.value:find(item, 1, true) ~= nil
	else
		for _, value in ipairs(self.value) do
			found = found or equal(value, item)
		end
	end
	check(self, found, 'to contain', item)
end

-- A Lua pattern the string matches
function Expectation:toMatch(pattern)
	check(self, type(self.value) == 'string' and self.value:find(pattern) ~= nil, 'to match', pattern)
end

-- That calling the function raises an error, whose message contains text if given
function Expectation:toThrow(text)
	local ok, err = pcall(self.value)
	local pass = not ok and (text == nil or tostring(err):find(text, 1, true) ~= nil)
	if pass == self.negated then
		local expected = text and ' ' .. inspect(text, 0) or ''
		local threw = ok and '' or ', but it threw ' .. inspect(tostring(err), 0)
		error('expected the function' .. (self.negated and ' not' or '') .. ' to throw' .. expected .. threw, 2)
	end
end

-- A failed test's message, with the frames of your code it failed in (as file:line)
local function failure(err)
	local frames = js.array()
	for level = 2, 50 do
		local info = debug.getinfo(level, 'Sl')
		if not info then
			break
		end
		if info.source:sub(1, 1) == '@' and info.currentline > 0 and not info.source:find('^@workers%-lua/') then
			frames[#frames + 1] = info.source:sub(2) .. ':' .. info.currentline
		end
	end
	return { message = tostring(err), frames = frames }
end

-- Runs hooks and a test in order, keeping the first failure; after-each hooks run even when the test failed
local function runTest(entry)
	local chain = {}
	local scope = entry.scope
	while scope do
		table.insert(chain, 1, scope)
		scope = scope.parent
	end
	local ok, failed = true, nil
	for _, each in ipairs(chain) do
		for _, hook in ipairs(each.beforeEach) do
			if ok then
				ok, failed = xpcall(hook, failure)
			end
		end
	end
	if ok then
		ok, failed = xpcall(entry.fn, failure)
	end
	for i = #chain, 1, -1 do
		for _, hook in ipairs(chain[i].afterEach) do
			local hookOk, hookFailed = xpcall(hook, failure)
			if ok and not hookOk then
				ok, failed = hookOk, hookFailed
			end
		end
	end
	return ok, failed
end

-- Loads the test files ({ module = name, path = file } each) and runs their tests whose names contain filter, for
-- workers-lua test
function test.run(files, mainExports, env, ctx, filter)
	exports, test.env, test.ctx = mainExports, env, ctx
	tests = {}
	local results = js.array()
	for _, each in ipairs(files) do
		current = { names = {}, beforeEach = {}, afterEach = {} }
		file = each.path
		-- loaded again on each run, so its tests register again
		package.loaded[each.module] = nil
		local ok, failed = xpcall(require, failure, each.module)
		if not ok then
			results[#results + 1] = { file = file, name = 'loading the file', ok = false, error = failed.message, frames = failed.frames }
		end
	end
	for _, entry in ipairs(tests) do
		if filter == nil or entry.name:find(filter, 1, true) then
			local ok, failed = runTest(entry)
			results[#results + 1] =
				{ file = entry.file, name = entry.name, ok = ok, error = failed and failed.message, frames = failed and failed.frames }
		end
	end
	return results
end

return test
