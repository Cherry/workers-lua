-- JavaScript from Lua. JavaScript values are JsValue userdata: index them, call them and iterate them as Lua values.
-- Calls that return a promise wait for it, so asynchronous APIs read as ordinary calls.
local core = require('js.core')

local AWAIT = core.AWAIT
local call = core.call
local isthenable = core.isthenable
local yield = coroutine.yield
local resume = coroutine.resume
local status = coroutine.status
local isyieldable = coroutine.isyieldable

local js = {}

-- Waits for a promise and returns its value, or raises what it rejected with. Other values are returned as they are.
-- owned says nothing else holds the promise, so the bridge lets go of it for the wait: see wl_thread_resume.
local function await(value, owned)
	if not isthenable(value) then
		return value
	end
	if not isyieldable() then
		error(
			'cannot wait for a JavaScript promise here: Lua cannot yield across C functions such as table.sort or string.gsub callbacks',
			2
		)
	end
	local ok, result = yield(AWAIT, value, owned == true)
	if not ok then
		error(result, 0)
	end
	return result
end

-- A call's result, waited on when it's a promise: one only this call has seen
local function settle(result, pending)
	if pending then
		return await(result, true)
	end
	return result
end

local metatable = core.metatable
metatable.__index = core.get
metatable.__newindex = core.set
metatable.__call = function(fn, ...)
	return settle(call(fn, ...))
end
metatable.__len = core.len
metatable.__tostring = core.tostring
metatable.__eq = core.equals
metatable.__pairs = function(value)
	local entries = core.entries(value)
	local i = -1
	return function()
		i = i + 2
		return entries[i], entries[i + 1]
	end
end

-- A coroutine that waits on a promise yields to the host, through any coroutines that resumed it. Lua code
-- that runs its own coroutines keeps working: resume passes the wait up, and hands the result back down.
local function relay(co, ok, first, ...)
	if ok and first == AWAIT and status(co) == 'suspended' then
		local promise, owned = ...
		return relay(co, resume(co, pcall(await, promise, owned)))
	end
	return ok, first, ...
end

coroutine.resume = function(co, ...)
	return relay(co, resume(co, ...))
end

-- A JavaScript array or other iterable is read whole, in one call rather than one for each element, so like pairs,
-- ipairs goes over the elements it had when the loop started: all of them, with nil for null and undefined
local rawipairs = ipairs
local elements = core.elements

local function holey(items, i)
	i = i + 1
	if i <= items.n then
		return i, items[i]
	end
end

ipairs = function(value)
	if type(value) == 'userdata' then
		local items, n = elements(value)
		if n then
			items.n = n
			return holey, items, 0
		end
		if items then
			return rawipairs(items)
		end
	end
	return rawipairs(value)
end

local function unwrap(co, ok, ...)
	if not ok then
		coroutine.close(co)
		error((...), 0)
	end
	return ...
end

coroutine.wrap = function(fn)
	local co = coroutine.create(fn)
	return function(...)
		return unwrap(co, coroutine.resume(co, ...))
	end
end

local arraymeta = core.arraymeta

js.global = core.global()
js.null = core.null
js.await = await

-- new Ctor(...)
function js.new(ctor, ...)
	return (core.new(ctor, ...))
end

-- fn.call(this, ...), waiting on a promise it returns
function js.call(fn, this, ...)
	return settle(core.apply(fn, this, ...))
end

-- Calls fn without waiting on the promise it returns, to pass the promise on (to ctx:waitUntil(), say)
function js.nowait(fn, ...)
	return (call(fn, ...))
end

-- Runs fn(...) concurrently, returning a promise of its result
js.spawn = core.spawn

js.typeof = core.typeof
js.instanceof = core.instanceof
js.isvalue = core.isref
js.tobytes = core.tobytes
local frombytes = core.frombytes
local Blob = js.global.Blob

-- A Blob, as a WebSocket's binary message or a form's file is, is read by waiting on its bytes
function js.frombytes(buffer)
	if type(buffer) == 'userdata' and core.instanceof(buffer, Blob) then
		buffer = buffer:arrayBuffer()
	end
	return frombytes(buffer)
end

-- A table converted to JavaScript, as a JsValue
js.tojs = core.tojs

-- Marks a table to convert to a JavaScript array even when it is empty
function js.array(t)
	return setmetatable(t or {}, arraymeta)
end

-- A JavaScript array or plain object converted to Lua tables, deeply. Other values are returned as they are.
js.tolua = core.tolua

return js
