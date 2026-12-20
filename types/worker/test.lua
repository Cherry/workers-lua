---@meta worker.test
-- require('worker.test'): tests that workers-lua test runs inside the Worker, for the Lua language server (LuaLS).

---Matchers on a value; each raises a failure at the line that called it.
---@class worker.Expectation
---@field never worker.Expectation the same matchers, each expecting the opposite
local Expectation = {}

---That the value is expected (==).
---@param expected any
function Expectation:toBe(expected) end

---That the value has the same contents as expected, comparing tables, JavaScript arrays and plain objects deeply.
---@param expected any
function Expectation:toEqual(expected) end

function Expectation:toBeNil() end

---That the value is neither nil nor false.
function Expectation:toBeTruthy() end

---That a string contains the text, or a table or JavaScript array has an element equal to item.
---@param item any
function Expectation:toContain(item) end

---That a string matches the Lua pattern.
---@param pattern string
function Expectation:toMatch(pattern) end

---That calling the function raises an error, whose message contains text when given.
---@param text? string
function Expectation:toThrow(text) end

---@class worker.test
---The Worker's bindings, as the handlers get them.
---@field env Env
---@field ctx ExecutionContext
local test = {}

---Groups tests under a name, with the hooks registered inside it.
---@param name string
---@param fn fun()
function test.describe(name, fn) end

---A test, run in workers-lua test after every test file has loaded.
---@param name string
---@param fn fun()
function test.it(name, fn) end

---Runs fn before each test in the enclosing describe, or in the file when called at its top level.
---@param fn fun()
function test.beforeEach(fn) end

---Runs fn after each test in the enclosing describe, or in the file, even when the test failed.
---@param fn fun()
function test.afterEach(fn) end

---Calls the Worker's fetch handler, with test.env and test.ctx. A string result becomes a Response.
---@param input string|Request a path such as '/users/1' (on http://localhost), a URL or a Request
---@param init? RequestInit
---@return Response
function test.fetch(input, init) end

---@param value any
---@return worker.Expectation
function test.expect(value) end

return test
