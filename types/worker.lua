---@meta worker
-- require('worker'): helpers for writing Workers in Lua, for the Lua language server (LuaLS).

---What a fetch handler returns: a Response, or a string for a 200 text response.
---@alias worker.Result Response|string

---The table the main module returns. Annotate it to type the handlers' arguments:
---
---    ---@type worker.Handlers
---    local handlers = { fetch = function(request, env, ctx) return 'Hello!' end }
---    return handlers
---
---Any other function is an RPC method of the default export, called with the entrypoint as self.
---@class worker.Handlers
---@field fetch? fun(request: Request, env: Env, ctx: ExecutionContext): worker.Result
---@field scheduled? fun(controller: ScheduledController, env: Env, ctx: ExecutionContext)
---@field queue? fun(batch: MessageBatch, env: Env, ctx: ExecutionContext)
---@field email? fun(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext)
---@field tail? fun(events: TraceItem[], env: Env, ctx: ExecutionContext)
---@field connect? fun(socket: Socket, env: Env, ctx: ExecutionContext)
---@field [string] any

---A Durable Object class, from worker.DurableObject(). Declare yours as a subclass:
---
---    ---@class Counter: worker.DurableObject
---    local Counter = worker.DurableObject()
---@class worker.DurableObject
---@field ctx DurableObjectState
---@field env Env
---@field new? fun(ctx: DurableObjectState, env: Env): worker.DurableObject
---@field fetch? fun(self: worker.DurableObject, request: Request): worker.Result
---@field alarm? fun(self: worker.DurableObject, info: { retryCount: integer, isRetry: boolean })
---@field webSocketMessage? fun(self: worker.DurableObject, ws: WebSocket, message: string|ArrayBuffer)
---@field webSocketClose? fun(self: worker.DurableObject, ws: WebSocket, code: integer, reason: string, wasClean: boolean)
---@field webSocketError? fun(self: worker.DurableObject, ws: WebSocket, error: any)

---A named entrypoint class, from worker.WorkerEntrypoint(), for service bindings with an entrypoint. Its methods are
---called by RPC.
---@class worker.WorkerEntrypoint
---@field ctx ExecutionContext
---@field env Env
---@field fetch? fun(self: worker.WorkerEntrypoint, request: Request): worker.Result

---A Workflow class, from worker.WorkflowEntrypoint().
---@class worker.WorkflowEntrypoint
---@field ctx ExecutionContext
---@field env Env
---@field run? fun(self: worker.WorkflowEntrypoint, event: WorkflowEvent, step: WorkflowStep): any

---A Response's init: { status = 404, headers = { ['cache-control'] = 'no-store' } }
---@alias worker.ResponseInit ResponseInit

---@class worker.CookieOptions
---@field maxAge? number seconds
---@field expires? number seconds since the epoch
---@field path? string
---@field domain? string
---@field secure? boolean
---@field httpOnly? boolean
---@field sameSite? 'Strict'|'Lax'|'None'
---@field partitioned? boolean

---@alias worker.HashAlgorithm 'md5'|'sha1'|'sha256'|'sha384'|'sha512'

---@class worker
local worker = {}

---@class worker.Response
worker.Response = {}

---new Response(body, init), with a Lua string body sent as its bytes. init may be a Response, to copy its status
---and headers.
---@param body? BodyInit
---@param init? ResponseInit|Response
---@return Response
function worker.Response.new(body, init) end

---A response with content-type text/plain.
---@param text string
---@param init? ResponseInit
---@return Response
function worker.Response.text(text, init) end

---A response with content-type text/html.
---@param html string
---@param init? ResponseInit
---@return Response
function worker.Response.html(html, init) end

---The value as JSON, with content-type application/json. Empty tables encode as {}: use js.array() for [], and
---js.null for null.
---@param value any
---@param init? ResponseInit
---@return Response
function worker.Response.json(value, init) end

---@param url string
---@param status? 301|302|303|307|308
---@return Response
function worker.Response.redirect(url, status) end

---A text response with an error status, 500 by default.
---@param message string
---@param status? integer
---@return Response
function worker.Response.error(message, status) end

---A streamed response: producer(write) runs concurrently, and each write(chunk) waits until the client takes it.
---@param producer fun(write: fun(chunk: string|number|Uint8Array))
---@param init? ResponseInit
---@return Response
function worker.Response.stream(producer, init) end

---The 101 response that hands a WebSocket's client end to the browser.
---@param client WebSocket
---@return Response
function worker.Response.websocket(client) end

---fetch(input, init), returning the Response once its headers arrive.
---@param input RequestInfo
---@param init? RequestInit
---@return Response
function worker.fetch(input, init) end

---The two ends of a new WebSocketPair: the client end for the response, and the server end to accept() and use.
---@return WebSocket client
---@return WebSocket server
function worker.websocket() end

---Iterates a ReadableStream's chunks as Lua strings: for chunk in worker.chunks(request.body) do
---@param stream ReadableStream
---@return fun(): string?
function worker.chunks(stream) end

worker.json = {}

---JSON.stringify. Empty tables encode as {}: use js.array() for [], and js.null for null.
---@param value any
---@param indent? integer|string
---@return string
function worker.json.encode(value, indent) end

---JSON.parse, into Lua tables: null becomes nil.
---@param text string
---@return any
function worker.json.decode(text) end

---The parameters of a query string, or of a URL's query: the first value of a repeated name.
---@param url string
---@return table<string, string>
function worker.query(url) end

---A request's form fields (URL-encoded or multipart): strings, or File objects for uploads.
---@param request Request
---@return table<string, string|File>
function worker.form(request) end

worker.cookies = {}

---The cookies of a Request, its Headers or a Cookie header.
---@param source Request|Headers|string
---@return table<string, string>
function worker.cookies.parse(source) end

---A Set-Cookie header value.
---@param name string
---@param value string
---@param options? worker.CookieOptions
---@return string
function worker.cookies.serialize(name, value, options) end

worker.base64 = {}

---Base64 of a string's bytes; urlsafe uses the URL alphabet without padding.
---@param data string
---@param urlsafe? boolean
---@return string
function worker.base64.encode(data, urlsafe) end

---@param text string
---@param urlsafe? boolean
---@return string
function worker.base64.decode(text, urlsafe) end

worker.hex = {}

---@param data string
---@return string
function worker.hex.encode(data) end

---@param text string
---@return string
function worker.hex.decode(text) end

worker.crypto = {}

---The raw digest of data, as a string of bytes: worker.crypto.digest('sha256', data)
---@param name worker.HashAlgorithm
---@param data string
---@return string
function worker.crypto.digest(name, data) end

---The raw HMAC of data with key, as a string of bytes.
---@param name worker.HashAlgorithm
---@param key string
---@param data string
---@return string
function worker.crypto.hmac(name, key, data) end

---length bytes derived from password and salt with PBKDF2.
---@param password string
---@param salt string
---@param iterations integer
---@param length integer
---@param name? worker.HashAlgorithm sha256 by default
---@return string
function worker.crypto.pbkdf2(password, salt, iterations, length, name) end

---@param length integer
---@return string
function worker.crypto.randomBytes(length) end

---@return string
function worker.crypto.randomUUID() end

---Whether two strings are equal, in time that depends only on their length: for comparing secrets.
---@param a string
---@param b string
---@return boolean
function worker.crypto.equal(a, b) end

worker.password = {}

---A salted PBKDF2-SHA256 hash of a password, to store and check with worker.password.verify.
---@param password string
---@return string
function worker.password.hash(password) end

---@param password string
---@param stored string
---@return boolean
function worker.password.verify(password, stored) end

---Waits ms milliseconds.
---@param ms number
function worker.sleep(ms) end

---Runs fn(...) concurrently, returning a promise of its result, to wait on with js.await or hand to ctx:waitUntil().
---@param fn function
---@param ... any
---@return any promise
function worker.spawn(fn, ...) end

---Runs the functions concurrently and returns their results in order once all have finished.
---@param ... fun(): any
---@return any ...
function worker.all(...) end

---A Durable Object class to export from the main module, inheriting from base if given.
---@param base? table
---@return worker.DurableObject
function worker.DurableObject(base) end

---A named WorkerEntrypoint class to export from the main module, inheriting from base if given.
---@param base? table
---@return worker.WorkerEntrypoint
function worker.WorkerEntrypoint(base) end

---A Workflow class to export from the main module, inheriting from base if given.
---@param base? table
---@return worker.WorkflowEntrypoint
function worker.WorkflowEntrypoint(base) end

return worker
