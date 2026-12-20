-- Helpers for writing Workers in Lua. Everything else is the Workers API itself, through js.global and the env
-- and ctx a handler is given.
local js = require('js')

local global = js.global
local JSON = global.JSON
local Promise = global.Promise
local ResponseClass = global.Response
local Uint8Array = global.Uint8Array

local worker = {}

-- Lua strings are bytes, so they go into bodies as bytes rather than decoded as UTF-8 text
local function body(value)
	if type(value) == 'string' then
		return js.tobytes(value)
	end
	return value
end

-- A Response body: valid UTF-8 goes as a string, which workerd takes faster than bytes and encodes back to the same bytes
local function responseBody(value)
	if type(value) == 'string' and not utf8.len(value) then
		return js.tobytes(value)
	end
	return value
end

-- A copy of init with a default header, unless init sets that header itself
local function withHeader(init, name, value)
	local result = {}
	for key, item in pairs(init) do
		result[key] = item
	end
	local headers = result.headers
	if headers == nil then
		result.headers = { [name] = value }
	elseif type(headers) == 'table' and headers[1] == nil then
		local copy = {}
		local found = false
		for key, item in pairs(headers) do
			copy[key] = item
			found = found or (type(key) == 'string' and key:lower() == name)
		end
		if not found then
			copy[name] = value
		end
		result.headers = copy
	else
		local copy = js.new(global.Headers, headers)
		if not copy:has(name) then
			copy:set(name, value)
		end
		result.headers = copy
	end
	return result
end

-- A Response constructor with a default content type; the usual init with no options is built in JavaScript once
local function typed(contentType)
	local default = js.tojs({ headers = { ['content-type'] = contentType } })
	return function(value, init)
		if init == nil then
			return js.new(ResponseClass, responseBody(value), default)
		end
		return js.new(ResponseClass, responseBody(value), withHeader(init, 'content-type', contentType))
	end
end

worker.Response = {}

-- new Response(body, init), with a Lua string body sent as its bytes
function worker.Response.new(value, init)
	return js.new(ResponseClass, responseBody(value), init)
end

worker.Response.text = typed('text/plain;charset=UTF-8')
worker.Response.html = typed('text/html;charset=UTF-8')

-- The value as JSON. Empty tables encode as {}: use js.array() for an empty array, and js.null for null.
function worker.Response.json(value, init)
	return ResponseClass.json(value, init)
end

function worker.Response.redirect(url, status)
	return ResponseClass.redirect(url, status or 302)
end

function worker.Response.error(message, status)
	return worker.Response.text(message, { status = status or 500 })
end

-- A streamed response: producer(write) runs concurrently, and each write(chunk) waits until the client takes it.
-- write takes strings, numbers (as io.write does) and Uint8Arrays.
function worker.Response.stream(producer, init)
	local stream = js.new(global.TransformStream)
	local writer = stream.writable:getWriter()
	js.spawn(function()
		local ok, err = pcall(producer, function(chunk)
			if type(chunk) == 'number' then
				chunk = tostring(chunk)
			end
			writer:write(body(chunk))
		end)
		if ok then
			writer:close()
		else
			-- the client may have gone, which rejects the abort too
			pcall(writer.abort, writer, tostring(err))
		end
	end)
	return js.new(ResponseClass, stream.readable, init)
end

-- The response that accepts a WebSocket, handing the client end to the browser
function worker.Response.websocket(client)
	return js.new(ResponseClass, js.null, { status = 101, webSocket = client })
end

-- fetch(input, init), returning the Response once its headers arrive
function worker.fetch(input, init)
	return global.fetch(input, init)
end

-- The two ends of a new WebSocket: the client end for the response, and the server end to accept() and use
function worker.websocket()
	local pair = js.new(global.WebSocketPair)
	return pair[0], pair[1]
end

-- Iterates a ReadableStream (such as request.body) as Lua strings: for chunk in worker.chunks(request.body) do
function worker.chunks(stream)
	local reader = stream:getReader()
	return function()
		local result = reader:read()
		if result.done then
			return nil
		end
		return js.frombytes(result.value)
	end
end

worker.json = {}

-- JSON text of a Lua value. Empty tables encode as {}: use js.array() for an empty array, and js.null for null.
function worker.json.encode(value, indent)
	return JSON.stringify(value, js.null, indent)
end

-- A Lua value of JSON text: objects and arrays become tables, and null becomes nil
function worker.json.decode(text)
	return js.tolua(JSON.parse(text))
end

local function unescape(text)
	return (text:gsub('%%(%x%x)', function(hex)
		return string.char(tonumber(hex, 16))
	end))
end

local function escape(text)
	return (text:gsub("[^%w%-_%.!~%*'%(%)]", function(char)
		return string.format('%%%02X', char:byte())
	end))
end

-- The parameters of a query string, or of a URL's query: name = value, the first value of a repeated name
function worker.query(url)
	local params = {}
	-- a ? after the # is part of the fragment
	local query = url:match('^[^?#]*%?([^#]*)')
	if not query then
		-- a URL or a path without a ? has no parameters; any other text is a query string itself
		if url:find('^%a[%w+.-]*://') or url:sub(1, 1) == '/' then
			return params
		end
		query = url
	end
	for pair in query:gmatch('[^&]+') do
		local name, value = pair:match('^([^=]*)=?(.*)$')
		-- a form-encoded query writes spaces as +
		name = unescape((name:gsub('%+', ' ')))
		if params[name] == nil then
			params[name] = unescape((value:gsub('%+', ' ')))
		end
	end
	return params
end

-- A request's form fields (URL-encoded or multipart), name = value: strings, or File objects for uploads
function worker.form(request)
	local fields = {}
	for name, value in pairs(request:formData()) do
		if fields[name] == nil then
			fields[name] = value
		end
	end
	return fields
end

worker.cookies = {}

-- Scan from the first non-space to the last without retrying a whitespace run at every position.
local function trim(text)
	local first = text:find('%S')
	if not first then
		return ''
	end
	return text:match('^.*%S', first)
end

-- The cookies of a Request, its Headers or a Cookie header, as name = value
function worker.cookies.parse(source)
	local header = source
	if js.isvalue(source) then
		header = (source.headers or source):get('cookie')
	end
	local cookies = {}
	for pair in (header or ''):gmatch('[^;]+') do
		local equals = pair:find('=', 1, true)
		if equals then
			local name = trim(pair:sub(1, equals - 1))
			if name ~= '' and cookies[name] == nil then
				local value = trim(pair:sub(equals + 1))
				cookies[name] = unescape(value:match('^"(.*)"$') or value)
			end
		end
	end
	return cookies
end

-- Whether text can be an attribute's value: a ; or a control character would start another attribute or header
local function attribute(text, what)
	text = tostring(text)
	if text:find('[;%c]') then
		error('invalid cookie ' .. what, 3)
	end
	return text
end

-- A Set-Cookie header value. options: maxAge (seconds), expires (epoch seconds), path, domain, secure, httpOnly,
-- sameSite ('Strict', 'Lax' or 'None') and partitioned. The value is escaped; a name, path, domain or sameSite that
-- would break out of its place in the header raises an error.
function worker.cookies.serialize(name, value, options)
	options = options or {}
	-- a cookie name is an HTTP token
	if name == '' or name:find("[^%w!#$%%&'*+.^_`|~-]") then
		error('invalid cookie name', 2)
	end
	local parts = { name .. '=' .. escape(value) }
	if options.maxAge then
		parts[#parts + 1] = 'Max-Age=' .. math.floor(options.maxAge)
	end
	if options.expires then
		parts[#parts + 1] = 'Expires=' .. os.date('!%a, %d %b %Y %H:%M:%S GMT', options.expires)
	end
	if options.domain then
		parts[#parts + 1] = 'Domain=' .. attribute(options.domain, 'domain')
	end
	if options.path then
		parts[#parts + 1] = 'Path=' .. attribute(options.path, 'path')
	end
	if options.sameSite then
		parts[#parts + 1] = 'SameSite=' .. attribute(options.sameSite, 'sameSite')
	end
	if options.secure then
		parts[#parts + 1] = 'Secure'
	end
	if options.httpOnly then
		parts[#parts + 1] = 'HttpOnly'
	end
	if options.partitioned then
		parts[#parts + 1] = 'Partitioned'
	end
	return table.concat(parts, '; ')
end

local URLSAFE = js.tojs({ alphabet = 'base64url', omitPadding = true })
local URLSAFE_DECODE = js.tojs({ alphabet = 'base64url' })

-- Base64 and hex in Lua, for Node 24, which lacks Uint8Array's methods for them that workerd has. They're checked for
-- on each call rather than at load, as a build records the loaded library in Node into the snapshot workerd starts from.
local B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
-- Built on first fallback decode so Workers on workerd don't carry the lookup table in their snapshot
local B64_VALUES
local function b64Values()
	if not B64_VALUES then
		B64_VALUES = {}
		for i = 1, #B64 do
			B64_VALUES[B64:byte(i)] = i - 1
		end
	end
	return B64_VALUES
end
local URLSAFE_CHARS = { ['+'] = '-', ['/'] = '_', ['='] = '' }
local STANDARD_CHARS = { ['-'] = '+', ['_'] = '/' }

local function b64(value)
	return B64:sub(value + 1, value + 1)
end

local function base64Encode(data, urlsafe)
	local out = {}
	for i = 1, #data, 3 do
		local a, b, c = data:byte(i, i + 2)
		local n = (a << 16) | ((b or 0) << 8) | (c or 0)
		local third = '='
		local fourth = '='
		if b then
			third = b64((n >> 6) & 63)
		end
		if c then
			fourth = b64(n & 63)
		end
		out[#out + 1] = b64(n >> 18) .. b64((n >> 12) & 63) .. third .. fourth
	end
	local text = table.concat(out)
	if urlsafe then
		text = text:gsub('[+/=]', URLSAFE_CHARS)
	end
	return text
end

local function base64Decode(text, urlsafe)
	text = text:gsub('%s', ''):gsub('=?=$', '')
	if urlsafe then
		if text:find('[+/]') then
			error('invalid base64url', 3)
		end
		text = text:gsub('[-_]', STANDARD_CHARS)
	end
	if #text % 4 == 1 or text:find('[^%w+/]') then
		error('invalid base64', 3)
	end
	local out = {}
	local values = b64Values()
	for i = 1, #text, 4 do
		local group = text:sub(i, i + 3)
		local n = 0
		for j = 1, 4 do
			n = (n << 6) | (values[group:byte(j)] or 0)
		end
		out[#out + 1] = string.char(n >> 16, (n >> 8) & 255, n & 255):sub(1, #group - 1)
	end
	return table.concat(out)
end

worker.base64 = {}

-- Base64 of a string's bytes; urlsafe uses the URL alphabet without padding
function worker.base64.encode(data, urlsafe)
	if not Uint8Array.fromBase64 then
		return base64Encode(data, urlsafe)
	end
	return js.tobytes(data):toBase64(urlsafe and URLSAFE or nil)
end

function worker.base64.decode(text, urlsafe)
	if not Uint8Array.fromBase64 then
		return base64Decode(text, urlsafe)
	end
	return js.frombytes(Uint8Array.fromBase64(text, urlsafe and URLSAFE_DECODE or nil))
end

worker.hex = {}

function worker.hex.encode(data)
	if not Uint8Array.fromHex then
		return (data:gsub('.', function(char)
			return ('%02x'):format(char:byte())
		end))
	end
	return js.tobytes(data):toHex()
end

function worker.hex.decode(text)
	if not Uint8Array.fromHex then
		if #text % 2 == 1 or text:find('%X') then
			error('invalid hex', 2)
		end
		return (text:gsub('%x%x', function(pair)
			return string.char(tonumber(pair, 16))
		end))
	end
	return js.frombytes(Uint8Array.fromHex(text))
end

local ALGORITHMS = { md5 = 'MD5', sha1 = 'SHA-1', sha256 = 'SHA-256', sha384 = 'SHA-384', sha512 = 'SHA-512' }

local function algorithm(name)
	return ALGORITHMS[(name or 'sha256'):lower():gsub('-', '')] or error('unknown hash algorithm ' .. tostring(name), 3)
end

local function subtle()
	return global.crypto.subtle
end

worker.crypto = {}

-- The raw digest of data: worker.crypto.digest('sha256', data)
function worker.crypto.digest(name, data)
	return js.frombytes(subtle():digest(algorithm(name), js.tobytes(data)))
end

-- The raw HMAC of data with key: worker.crypto.hmac('sha256', key, data)
function worker.crypto.hmac(name, key, data)
	local crypto = subtle()
	local hash = algorithm(name)
	local imported = crypto:importKey('raw', js.tobytes(key), { name = 'HMAC', hash = hash }, false, js.array({ 'sign' }))
	return js.frombytes(crypto:sign('HMAC', imported, js.tobytes(data)))
end

-- length bytes derived from password and salt with PBKDF2
function worker.crypto.pbkdf2(password, salt, iterations, length, name)
	local crypto = subtle()
	local key = crypto:importKey('raw', js.tobytes(password), 'PBKDF2', false, js.array({ 'deriveBits' }))
	local params = { name = 'PBKDF2', salt = js.tobytes(salt), iterations = iterations, hash = algorithm(name) }
	return js.frombytes(crypto:deriveBits(params, key, length * 8))
end

function worker.crypto.randomBytes(length)
	local bytes = js.new(Uint8Array, length)
	global.crypto:getRandomValues(bytes)
	return js.frombytes(bytes)
end

function worker.crypto.randomUUID()
	return global.crypto:randomUUID()
end

-- Whether two strings are equal, in time that depends only on their length
function worker.crypto.equal(a, b)
	if #a ~= #b then
		return false
	end
	local difference = 0
	for i = 1, #a do
		difference = difference | (a:byte(i) ~ b:byte(i))
	end
	return difference == 0
end

worker.password = {}

-- The most iterations Workers' PBKDF2 allows
local PASSWORD_ITERATIONS = 100000

-- A salted PBKDF2-SHA256 hash of a password, to store and check with worker.password.verify
function worker.password.hash(password)
	local salt = worker.crypto.randomBytes(16)
	local hash = worker.crypto.pbkdf2(password, salt, PASSWORD_ITERATIONS, 32)
	return string.format('pbkdf2-sha256$%d$%s$%s', PASSWORD_ITERATIONS, worker.base64.encode(salt), worker.base64.encode(hash))
end

function worker.password.verify(password, stored)
	local iterations, salt, hash = stored:match('^pbkdf2%-sha256%$(%d+)%$([^$]+)%$([^$]+)$')
	if not iterations then
		return false
	end
	local expected = worker.base64.decode(hash)
	local actual = worker.crypto.pbkdf2(password, worker.base64.decode(salt), tonumber(iterations), #expected)
	return worker.crypto.equal(actual, expected)
end

-- Waits ms milliseconds
function worker.sleep(ms)
	local promise = js.new(Promise, function(resolve)
		global.setTimeout(resolve, ms)
	end)
	-- true: nothing else holds the promise, so a sleep whose request was cancelled doesn't keep its thread
	js.await(promise, true)
end

-- Runs fn(...) concurrently, returning a promise of its result, to wait on with js.await or hand to ctx:waitUntil()
worker.spawn = js.spawn

-- Runs the functions concurrently and returns their results in order once all have finished
function worker.all(...)
	local promises = js.array()
	for i = 1, select('#', ...) do
		promises[i] = js.spawn((select(i, ...)))
	end
	local results = Promise.all(promises)
	local values = {}
	for i = 1, #results do
		values[i] = results[i]
	end
	return table.unpack(values, 1, #promises)
end

-- Classes to export from the main module. Each takes an optional base class to inherit from.
local function classKind(kind)
	return function(base)
		local class = { __kind = kind }
		class.__index = class
		if base then
			setmetatable(class, { __index = base })
		end
		return class
	end
end

worker.DurableObject = classKind('DurableObject')
worker.WorkerEntrypoint = classKind('WorkerEntrypoint')
worker.WorkflowEntrypoint = classKind('WorkflowEntrypoint')

return worker
