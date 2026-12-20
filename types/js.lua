---@meta js
-- require('js'): JavaScript from Lua, for the Lua language server (LuaLS).

---JavaScript's null, for where undefined (nil) means something else.
---@class js.null

---@class js.Console
local Console = {}

---@param ... any
function Console.log(...) end

---@param ... any
function Console.info(...) end

---@param ... any
function Console.warn(...) end

---@param ... any
function Console.error(...) end

---@param ... any
function Console.debug(...) end

---globalThis. Constructors are called with js.new: js.new(js.global.URL, request.url)
---@class js.Global
---@field console js.Console
---@field JSON JsObject
---@field Promise JsObject
---@field Math JsObject
---@field Object JsObject
---@field Array JsObject
---@field Date JsObject
---@field URL JsObject
---@field URLSearchParams JsObject
---@field Headers JsObject
---@field Request JsObject
---@field Response JsObject
---@field HTMLRewriter JsObject
---@field FormData JsObject
---@field Blob JsObject
---@field File JsObject
---@field Uint8Array JsObject
---@field TextEncoder JsObject
---@field TextDecoder JsObject
---@field ReadableStream JsObject
---@field WritableStream JsObject
---@field TransformStream JsObject
---@field AbortController JsObject
---@field WebSocketPair JsObject
---@field crypto JsObject
---@field caches JsObject
---@field [string] any
local Global = {}

---@param input RequestInfo
---@param init? RequestInit
---@return Response
function Global.fetch(input, init) end

---@param value any
---@return any
function Global.structuredClone(value) end

---@class js
local js = {}

---@type js.Global
js.global = nil

---@type js.null
js.null = nil

---new Ctor(...)
---@param ctor JsObject
---@param ... any
---@return any
function js.new(ctor, ...) end

---Waits for a promise you hold and returns its value, raising what it rejects with. Calls wait for theirs already.
---@param promise any
---@return any
function js.await(promise) end

---Calls fn without waiting on the promise it returns, to pass the promise on (to ctx:waitUntil(), say).
---@param fn function|JsObject
---@param ... any
---@return any promise
function js.nowait(fn, ...) end

---Runs fn(...) concurrently, returning a promise of its result.
---@param fn function
---@param ... any
---@return any promise
function js.spawn(fn, ...) end

---fn.call(this, ...), waiting on a promise it returns.
---@param fn JsObject
---@param this any
---@param ... any
---@return any
function js.call(fn, this, ...) end

---Marks a table to convert to a JavaScript array, even when it is empty or has holes.
---@generic T: table
---@param t? T
---@return T
function js.array(t) end

---A Lua value converted to JavaScript deeply, as a JsObject.
---@param value any
---@return any
function js.tojs(value) end

---A JavaScript array or plain object converted to Lua tables deeply. null and undefined become nil.
---@param value any
---@return any
function js.tolua(value) end

---A Lua string's bytes, as a Uint8Array.
---@param s string
---@return Uint8Array
function js.tobytes(s) end

---A buffer, typed array or Blob read into a Lua string, byte for byte.
---@param buffer ArrayBuffer|Uint8Array|Blob|JsObject
---@return string
function js.frombytes(buffer) end

---JavaScript's typeof of a value.
---@param value any
---@return 'undefined'|'object'|'boolean'|'number'|'bigint'|'string'|'symbol'|'function'
function js.typeof(value) end

---@param value any
---@param ctor JsObject
---@return boolean
function js.instanceof(value, ctor) end

---Whether a value is a reference to a JavaScript value, rather than a Lua one.
---@param value any
---@return boolean
function js.isvalue(value) end

return js
