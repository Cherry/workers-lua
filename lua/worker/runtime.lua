-- Dispatches the Worker's events to the main module's exports. The JavaScript runtime (src/runtime/worker.ts) calls
-- the function this module returns.
local js = require('js')
local worker = require('worker')

local console = js.global.console

-- print() writes to the Worker's logs, as console.log does
print = function(...)
	local parts = {}
	for i = 1, select('#', ...) do
		parts[i] = tostring((select(i, ...)))
	end
	console.log(table.concat(parts, '\t'))
end

-- a Worker can't exit; an error ends the request instead
os.exit = function()
	error('os.exit is not available in a Worker', 2)
end

-- Functions of the main table that are event handlers; its other functions are RPC methods
local HANDLERS = { fetch = true, scheduled = true, queue = true, email = true, tail = true, connect = true }

local exports
-- Durable Object instances by id, which live as long as their JavaScript object
local objects = {}
local nextObject = 0

local function export(name)
	local value = exports[name]
	if value == nil then
		error(string.format("the main module doesn't export '%s'", name), 0)
	end
	return value
end

-- A JavaScript value goes back as it is, since workerd rejects one that isn't a Response, and asking costs every request
local function toResponse(value)
	if js.isvalue(value) then
		return value
	end
	if type(value) == 'string' then
		return worker.Response.text(value)
	end
	error(string.format('a fetch handler must return a Response or a string, not %s', type(value)), 0)
end

local function instantiate(class, ctx, env)
	if class.new then
		return class.new(ctx, env)
	end
	return setmetatable({ ctx = ctx, env = env }, { __index = class })
end

local function invoke(object, method, ...)
	local fn = object[method]
	if type(fn) ~= 'function' then
		error(string.format("'%s' is not a method of this class", method), 0)
	end
	local result = fn(object, ...)
	if method == 'fetch' then
		return toResponse(result)
	end
	return result
end

-- Whether a function is one other Workers can call by RPC: a name starting with _ keeps it to its own module
local function public(name)
	return type(name) == 'string' and name:sub(1, 1) ~= '_'
end

-- The methods a class's instances have, through its __index chain, for the JavaScript class to define
local function methods(class)
	local names = js.array()
	local seen = { new = true }
	local current = class
	for _ = 1, 16 do
		if type(current) ~= 'table' then
			break
		end
		for key, value in pairs(current) do
			if public(key) and type(value) == 'function' and not seen[key] then
				seen[key] = true
				names[#names + 1] = key
			end
		end
		local meta = getmetatable(current)
		current = meta and meta.__index
	end
	table.sort(names)
	return names
end

local events = {}

-- Loads the main module, with the JavaScript modules it may require, such as cloudflare:sockets
function events.init(main, imports)
	for name, value in pairs(imports or {}) do
		package.preload[name] = function()
			return value
		end
	end
	exports = require(main)
	if type(exports) ~= 'table' then
		error(string.format("the main module '%s' must return a table of handlers, not %s", main, type(exports)), 0)
	end
end

-- What the main module exports, for the build to generate the JavaScript exports
function events.describe(main, imports)
	events.init(main, imports)
	local description = { handlers = js.array(), methods = js.array(), classes = {} }
	for name, value in pairs(exports) do
		if type(name) == 'string' and type(value) == 'function' then
			if HANDLERS[name] then
				description.handlers[#description.handlers + 1] = name
			elseif public(name) then
				description.methods[#description.methods + 1] = name
			end
		elseif type(name) == 'string' and type(value) == 'table' then
			description.classes[name] = { kind = rawget(value, '__kind') or js.null, methods = methods(value) }
		end
	end
	table.sort(description.handlers)
	table.sort(description.methods)
	return description
end

function events.fetch(request, env, ctx)
	return toResponse(export('fetch')(request, env, ctx))
end

-- scheduled, queue, email, tail and connect
function events.event(name, ...)
	return export(name)(...)
end

-- An RPC call to the default entrypoint: a method of the main table, with self holding env and ctx
function events.rpc(ctx, env, method, ...)
	return invoke(setmetatable({ ctx = ctx, env = env }, { __index = exports }), method, ...)
end

-- A call to a WorkerEntrypoint or WorkflowEntrypoint, on an instance made for the call
function events.call(name, ctx, env, method, ...)
	return invoke(instantiate(export(name), ctx, env), method, ...)
end

-- Creates an instance of an exported Durable Object class and returns its id
function events.construct(name, ctx, env)
	nextObject = nextObject + 1
	-- The constructor can yield while another object is being made.
	local id = nextObject
	objects[id] = instantiate(export(name), ctx, env)
	return id
end

function events.invoke(id, method, ...)
	return invoke(objects[id], method, ...)
end

function events.release(id)
	objects[id] = nil
end

return function(event, ...)
	return events[event](...)
end
