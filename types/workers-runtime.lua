---@meta _
-- The Workers runtime's classes as Lua sees them, for the Lua language server (LuaLS). Methods that return a
-- promise in JavaScript return its value here, since a call waits for it; null and undefined are nil, and
-- JavaScript arrays index from 1.

---The bindings of the Worker's config (cloudflare.config.ts or wrangler.*). workers-lua build (or workers-lua types)
---writes build/types/env.lua, which adds a field for each binding, var and secret.
---@class Env

---The Worker's exported classes (ctx.exports). workers-lua build (or workers-lua types) adds a field for each
---export declared in cloudflare.config.ts.
---@class Exports

---A JavaScript value that Lua holds a reference to: index it, call it, and iterate it with pairs.
---@class JsObject
---@field [any] any

---@alias BodyInit string|Uint8Array|ArrayBuffer|ReadableStream|FormData|URLSearchParams|Blob

---@alias HeadersInit Headers|table<string, string>|string[][]

---@alias RequestInfo Request|URL|string

---@class RequestInit
---@field method? string
---@field headers? HeadersInit
---@field body? BodyInit
---@field redirect? 'follow'|'manual'|'error'
---@field signal? AbortSignal
---@field cf? table

---@class ResponseInit
---@field status? integer
---@field statusText? string
---@field headers? HeadersInit
---@field webSocket? WebSocket
---@field encodeBody? 'automatic'|'manual'

---The body of a Request or Response, read once.
---@class Body
---@field body ReadableStream?
---@field bodyUsed boolean
local Body = {}

---@return string
function Body:text() end

---The body parsed as JSON: a JavaScript value, which js.tolua copies into Lua tables.
---@return any
function Body:json() end

---@return ArrayBuffer
function Body:arrayBuffer() end

---@return Uint8Array
function Body:bytes() end

---@return FormData
function Body:formData() end

---@return Blob
function Body:blob() end

---@class Headers
local Headers = {}

---@param name string
---@return string?
function Headers:get(name) end

---The Set-Cookie headers, which get joins into one.
---@return string[]
function Headers:getSetCookie() end

---@param name string
---@return boolean
function Headers:has(name) end

---@param name string
---@param value string
function Headers:set(name, value) end

---@param name string
---@param value string
function Headers:append(name, value) end

---@param name string
function Headers:delete(name) end

---@class Request: Body
---@field method string
---@field url string
---@field headers Headers
---@field redirect string
---@field signal AbortSignal
---@field cf IncomingRequestCfProperties?
local Request = {}

---@return Request
function Request:clone() end

---Cloudflare's details of an incoming request, such as country, colo and tlsVersion.
---@class IncomingRequestCfProperties
---@field asn? integer
---@field asOrganization? string
---@field colo? string
---@field country? string
---@field city? string
---@field continent? string
---@field region? string
---@field regionCode? string
---@field postalCode? string
---@field latitude? string
---@field longitude? string
---@field timezone? string
---@field httpProtocol? string
---@field tlsVersion? string
---@field tlsCipher? string
---@field clientTcpRtt? integer
---@field [string] any

---@class Response: Body
---@field status integer
---@field statusText string
---@field ok boolean
---@field headers Headers
---@field redirected boolean
---@field url string
---@field webSocket WebSocket?
local Response = {}

---@return Response
function Response:clone() end

---@class URL
---@field href string
---@field origin string
---@field protocol string
---@field username string
---@field password string
---@field host string
---@field hostname string
---@field port string
---@field pathname string
---@field search string
---@field searchParams URLSearchParams
---@field hash string
local URL = {}

---@return string
function URL:toString() end

---@class URLSearchParams
---@field size integer
local URLSearchParams = {}

---@param name string
---@return string?
function URLSearchParams:get(name) end

---@param name string
---@return string[]
function URLSearchParams:getAll(name) end

---@param name string
---@return boolean
function URLSearchParams:has(name) end

---@param name string
---@param value string
function URLSearchParams:set(name, value) end

---@param name string
---@param value string
function URLSearchParams:append(name, value) end

---@param name string
function URLSearchParams:delete(name) end

---@return string
function URLSearchParams:toString() end

---@class FormData
local FormData = {}

---@param name string
---@return string|File|nil
function FormData:get(name) end

---@param name string
---@return (string|File)[]
function FormData:getAll(name) end

---@param name string
---@return boolean
function FormData:has(name) end

---@param name string
---@param value string|Blob
---@param filename? string
function FormData:set(name, value, filename) end

---@param name string
---@param value string|Blob
---@param filename? string
function FormData:append(name, value, filename) end

---@param name string
function FormData:delete(name) end

---@class Blob
---@field size integer
---@field type string
local Blob = {}

---@return string
function Blob:text() end

---@return ArrayBuffer
function Blob:arrayBuffer() end

---@return Uint8Array
function Blob:bytes() end

---@return ReadableStream
function Blob:stream() end

---@param start? integer
---@param stop? integer
---@param contentType? string
---@return Blob
function Blob:slice(start, stop, contentType) end

---@class File: Blob
---@field name string
---@field lastModified number

---Bytes in JavaScript. js.frombytes reads them into a Lua string.
---@class ArrayBuffer
---@field byteLength integer
local ArrayBuffer = {}

---@param start? integer
---@param stop? integer
---@return ArrayBuffer
function ArrayBuffer:slice(start, stop) end

---Bytes in JavaScript, indexed from 1 like any JavaScript array. js.frombytes reads them into a Lua string.
---@class Uint8Array
---@field length integer
---@field byteLength integer
---@field buffer ArrayBuffer
---@field [integer] integer
local Uint8Array = {}

---@return string
function Uint8Array:toHex() end

---@param options? { alphabet?: 'base64'|'base64url', omitPadding?: boolean }
---@return string
function Uint8Array:toBase64(options) end

---@class ReadableStream
---@field locked boolean
local ReadableStream = {}

---@return ReadableStreamDefaultReader
function ReadableStream:getReader() end

---@param destination WritableStream
---@param options? { preventClose?: boolean, preventAbort?: boolean, preventCancel?: boolean, signal?: AbortSignal }
function ReadableStream:pipeTo(destination, options) end

---@param transform { readable: ReadableStream, writable: WritableStream }
---@return ReadableStream
function ReadableStream:pipeThrough(transform) end

---@return ReadableStream[]
function ReadableStream:tee() end

---@param reason? any
function ReadableStream:cancel(reason) end

---@class ReadableStreamReadResult
---@field done boolean
---@field value any

---@class ReadableStreamDefaultReader
local ReadableStreamDefaultReader = {}

---@return ReadableStreamReadResult
function ReadableStreamDefaultReader:read() end

function ReadableStreamDefaultReader:releaseLock() end

---@param reason? any
function ReadableStreamDefaultReader:cancel(reason) end

---@class WritableStream
---@field locked boolean
local WritableStream = {}

---@return WritableStreamDefaultWriter
function WritableStream:getWriter() end

---@class WritableStreamDefaultWriter
local WritableStreamDefaultWriter = {}

---@param chunk any
function WritableStreamDefaultWriter:write(chunk) end

function WritableStreamDefaultWriter:close() end

---@param reason? any
function WritableStreamDefaultWriter:abort(reason) end

function WritableStreamDefaultWriter:releaseLock() end

---@class TransformStream
---@field readable ReadableStream
---@field writable WritableStream

---@class AbortSignal
---@field aborted boolean
---@field reason any
local AbortSignal = {}

function AbortSignal:throwIfAborted() end

---@param event string
---@param listener fun(event: any)
function AbortSignal:addEventListener(event, listener) end

---@class WebSocket
---@field readyState integer
---@field binaryType 'blob'|'arraybuffer' what binary messages arrive as: Blobs by default
---@field url string?
---@field protocol string?
local WebSocket = {}

---Accepts the server end of a WebSocketPair, to use it from this Worker.
function WebSocket:accept() end

---@param message string|ArrayBuffer|Uint8Array
function WebSocket:send(message) end

---@param code? integer
---@param reason? string
function WebSocket:close(code, reason) end

---@param event 'message'|'close'|'error'|'open'
---@param listener fun(event: any)
function WebSocket:addEventListener(event, listener) end

---Keeps a value with a hibernatable WebSocket, for deserializeAttachment once the object wakes.
---@param value any
function WebSocket:serializeAttachment(value) end

---@return any
function WebSocket:deserializeAttachment() end

---A TCP socket, from require('cloudflare:sockets').connect or a connect handler.
---@class Socket
---@field readable ReadableStream
---@field writable WritableStream
---@field closed any
---@field opened any
local Socket = {}

function Socket:close() end

---@return Socket
function Socket:startTls() end

---@class HTMLRewriterContentOptions
---@field html? boolean content is HTML, not text to escape

---@class HTMLRewriterElement
---@field tagName string
---@field attributes JsObject an iterator of { name, value } pairs
---@field removed boolean
---@field namespaceURI string
local HTMLRewriterElement = {}

---@param name string
---@return string?
function HTMLRewriterElement:getAttribute(name) end

---@param name string
---@return boolean
function HTMLRewriterElement:hasAttribute(name) end

---@param name string
---@param value string
---@return HTMLRewriterElement
function HTMLRewriterElement:setAttribute(name, value) end

---@param name string
---@return HTMLRewriterElement
function HTMLRewriterElement:removeAttribute(name) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterElement
function HTMLRewriterElement:before(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterElement
function HTMLRewriterElement:after(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterElement
function HTMLRewriterElement:prepend(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterElement
function HTMLRewriterElement:append(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterElement
function HTMLRewriterElement:replace(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterElement
function HTMLRewriterElement:setInnerContent(content, options) end

---@return HTMLRewriterElement
function HTMLRewriterElement:remove() end

---@return HTMLRewriterElement
function HTMLRewriterElement:removeAndKeepContent() end

---@param handler fun(tag: HTMLRewriterEndTag)
function HTMLRewriterElement:onEndTag(handler) end

---@class HTMLRewriterEndTag
---@field name string
local HTMLRewriterEndTag = {}

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterEndTag
function HTMLRewriterEndTag:before(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterEndTag
function HTMLRewriterEndTag:after(content, options) end

---@return HTMLRewriterEndTag
function HTMLRewriterEndTag:remove() end

---A piece of a text node: one node may arrive as several, the last with lastInTextNode set and an empty text.
---@class HTMLRewriterText
---@field text string
---@field lastInTextNode boolean
---@field removed boolean
local HTMLRewriterText = {}

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterText
function HTMLRewriterText:before(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterText
function HTMLRewriterText:after(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterText
function HTMLRewriterText:replace(content, options) end

---@return HTMLRewriterText
function HTMLRewriterText:remove() end

---@class HTMLRewriterComment
---@field text string
---@field removed boolean
local HTMLRewriterComment = {}

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterComment
function HTMLRewriterComment:before(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterComment
function HTMLRewriterComment:after(content, options) end

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterComment
function HTMLRewriterComment:replace(content, options) end

---@return HTMLRewriterComment
function HTMLRewriterComment:remove() end

---@class HTMLRewriterDoctype
---@field name? string
---@field publicId? string
---@field systemId? string

---@class HTMLRewriterDocumentEnd
local HTMLRewriterDocumentEnd = {}

---@param content string
---@param options? HTMLRewriterContentOptions
---@return HTMLRewriterDocumentEnd
function HTMLRewriterDocumentEnd:append(content, options) end

---A handler may wait, on a fetch or a binding, and the document streams on when it returns.
---@class HTMLRewriterElementHandlers
---@field element? fun(element: HTMLRewriterElement)
---@field comments? fun(comment: HTMLRewriterComment)
---@field text? fun(text: HTMLRewriterText)

---The end handler's key is written ['end'], as end is a Lua keyword.
---@class HTMLRewriterDocumentHandlers
---@field doctype? fun(doctype: HTMLRewriterDoctype)
---@field comments? fun(comment: HTMLRewriterComment)
---@field text? fun(text: HTMLRewriterText)
---@field ["end"]? fun(document: HTMLRewriterDocumentEnd)

---js.new(js.global.HTMLRewriter): changes a response's HTML as it streams, by CSS selector.
---@class HTMLRewriter
local HTMLRewriter = {}

---@param selector string
---@param handlers HTMLRewriterElementHandlers
---@return HTMLRewriter
function HTMLRewriter:on(selector, handlers) end

---@param handlers HTMLRewriterDocumentHandlers
---@return HTMLRewriter
function HTMLRewriter:onDocument(handlers) end

---@param response Response
---@return Response
function HTMLRewriter:transform(response) end

---@alias TracingSpanStatusCode 'unset'|'ok'|'error'

---@class TracingSpanStatus
---@field code TracingSpanStatusCode
---@field message? string

---@class TracingSpanContext
---@field traceId string
---@field spanId string
---@field traceFlags integer

---@class TracingSpanLink
---@field context TracingSpanContext
---@field attributes? table<string, boolean|number|string>
---@field droppedAttributesCount? integer

---@alias TracingAttributeValue boolean|number|string|boolean[]|number[]|string[]

---@class Span
---@field isTraced boolean
local Span = {}

---@return TracingSpanContext
function Span:spanContext() end

---@param key string
---@param value TracingAttributeValue
---@return Span
function Span:setAttribute(key, value) end

---@param attributes table<string, TracingAttributeValue>
---@return Span
function Span:setAttributes(attributes) end

---@param exception string|table|JsObject
function Span:recordException(exception) end

---@param name string
---@return Span
function Span:updateName(name) end

---@param status TracingSpanStatus
---@return Span
function Span:setStatus(status) end

---span.end in JavaScript, since end is a Lua keyword.
function Span:end_() end

---@param link TracingSpanLink
---@return Span
function Span:addLink(link) end

---@param links TracingSpanLink[]
---@return Span
function Span:addLinks(links) end

---@class Tracing
---@field Span JsObject
local Tracing = {}

---@param name string
---@param callback fun(span: Span, ...: any): any
---@param ... any
---@return any
function Tracing:enterSpan(name, callback, ...) end

---@param name string
---@param callback fun(span: Span, ...: any): any
---@param ... any
---@return any
function Tracing:startActiveSpan(name, callback, ...) end

---@param name string
---@return Span
function Tracing:startSpan(name) end

---@return Span?
function Tracing:getActiveSpan() end

---@param span Span
---@param callback fun(...: any): any
---@param ... any
---@return any
function Tracing:withActiveSpan(span, callback, ...) end

---@class ExecutionContext
---@field props table
---@field exports Exports
---@field tracing Tracing
local ExecutionContext = {}

---Keeps the Worker running until the promise settles, after the response is sent. worker.spawn(fn) makes one.
---@param promise any
function ExecutionContext:waitUntil(promise) end

function ExecutionContext:passThroughOnException() end

---@class ScheduledController
---@field cron string
---@field scheduledTime number
local ScheduledController = {}

function ScheduledController:noRetry() end

---@class QueueRetryOptions
---@field delaySeconds? integer

---@class Message
---@field id string
---@field timestamp JsObject
---@field body any
---@field attempts integer
local Message = {}

function Message:ack() end

---@param options? QueueRetryOptions
function Message:retry(options) end

---@class MessageBatch
---@field queue string
---@field messages Message[]
local MessageBatch = {}

function MessageBatch:ackAll() end

---@param options? QueueRetryOptions
function MessageBatch:retryAll(options) end

---@class ForwardableEmailMessage
---@field from string
---@field to string
---@field headers Headers
---@field raw ReadableStream
---@field rawSize integer
local ForwardableEmailMessage = {}

---@param reason string
function ForwardableEmailMessage:setReject(reason) end

---@param to string
---@param headers? Headers
function ForwardableEmailMessage:forward(to, headers) end

---@param message JsObject an EmailMessage from require('cloudflare:email')
function ForwardableEmailMessage:reply(message) end

---An event a tail handler receives, describing one invocation of the Workers it tails.
---@class TraceItem
---@field scriptName string?
---@field outcome string
---@field eventTimestamp number?
---@field event table?
---@field logs { message: any[], level: string, timestamp: number }[]
---@field exceptions { name: string, message: string, timestamp: number }[]
---@field [string] any

-- Bindings

---@class KVNamespacePutOptions
---@field expiration? integer seconds since the epoch
---@field expirationTtl? integer seconds from now, at least 60
---@field metadata? any

---@class KVNamespaceListOptions
---@field prefix? string
---@field limit? integer
---@field cursor? string

---@class KVNamespaceListKey
---@field name string
---@field expiration? integer
---@field metadata? any

---@class KVNamespaceListResult
---@field keys KVNamespaceListKey[]
---@field list_complete boolean
---@field cursor? string

---@class KVNamespaceGetWithMetadataResult
---@field value any
---@field metadata any
---@field cacheStatus string?

---@class KVNamespace
local KVNamespace = {}

---The value of a key as a string, or nil when there is none. type 'json', 'arrayBuffer' or 'stream' reads it as that.
---@param key string
---@param type? 'text'|{ type?: 'text', cacheTtl?: integer }
---@return string?
---@overload fun(self: KVNamespace, key: string, type: 'json'|{ type: 'json', cacheTtl?: integer }): any
---@overload fun(self: KVNamespace, key: string, type: 'arrayBuffer'|{ type: 'arrayBuffer', cacheTtl?: integer }): ArrayBuffer?
---@overload fun(self: KVNamespace, key: string, type: 'stream'|{ type: 'stream', cacheTtl?: integer }): ReadableStream?
function KVNamespace:get(key, type) end

---@param key string
---@param type? 'text'|'json'|'arrayBuffer'|'stream'|{ type?: string, cacheTtl?: integer }
---@return KVNamespaceGetWithMetadataResult
function KVNamespace:getWithMetadata(key, type) end

---@param key string
---@param value string|ArrayBuffer|Uint8Array|ReadableStream
---@param options? KVNamespacePutOptions
function KVNamespace:put(key, value, options) end

---@param key string
function KVNamespace:delete(key) end

---@param options? KVNamespaceListOptions
---@return KVNamespaceListResult
function KVNamespace:list(options) end

---@class D1Meta
---@field duration number
---@field changes integer
---@field last_row_id integer
---@field rows_read integer
---@field rows_written integer
---@field [string] any

---@class D1Result
---@field results table<string, any>[]
---@field success boolean
---@field meta D1Meta

---@class D1ExecResult
---@field count integer
---@field duration number

---@class D1PreparedStatement
local D1PreparedStatement = {}

---Binds the ? parameters in order. Pass js.null for NULL, since nil arguments are undefined.
---@param ... any
---@return D1PreparedStatement
function D1PreparedStatement:bind(...) end

---The first row, or one column of it, or nil when there are no rows.
---@param column? string
---@return any
function D1PreparedStatement:first(column) end

---@return D1Result
function D1PreparedStatement:all() end

---@return D1Result
function D1PreparedStatement:run() end

---The rows as arrays of their values.
---@param options? { columnNames?: boolean }
---@return any[][]
function D1PreparedStatement:raw(options) end

---@class D1Database
local D1Database = {}

---@param query string
---@return D1PreparedStatement
function D1Database:prepare(query) end

---Runs statements in one transaction. Wrap the list in js.array() when it may be empty.
---@param statements D1PreparedStatement[]
---@return D1Result[]
function D1Database:batch(statements) end

---@param query string
---@return D1ExecResult
function D1Database:exec(query) end

---@param constraint? string 'first-primary', 'first-unconstrained' or a bookmark
---@return D1Database
function D1Database:withSession(constraint) end

---@class R2HTTPMetadata
---@field contentType? string
---@field contentLanguage? string
---@field contentDisposition? string
---@field contentEncoding? string
---@field cacheControl? string
---@field cacheExpiry? JsObject

---@class R2Object
---@field key string
---@field version string
---@field size integer
---@field etag string
---@field httpEtag string
---@field uploaded JsObject a Date
---@field httpMetadata R2HTTPMetadata?
---@field customMetadata table<string, string>?
---@field storageClass string
---@field range table?
local R2Object = {}

---Sets the object's HTTP metadata (content-type and the like) on headers.
---@param headers Headers
function R2Object:writeHttpMetadata(headers) end

---@class R2ObjectBody: R2Object, Body

---@class R2GetOptions
---@field onlyIf? table|Headers
---@field range? { offset?: integer, length?: integer, suffix?: integer }|Headers

---@class R2PutOptions
---@field onlyIf? table|Headers
---@field httpMetadata? R2HTTPMetadata|Headers
---@field customMetadata? table<string, string>
---@field md5? string|ArrayBuffer
---@field sha256? string|ArrayBuffer
---@field storageClass? string

---@class R2ListOptions
---@field limit? integer
---@field prefix? string
---@field cursor? string
---@field delimiter? string
---@field startAfter? string
---@field include? ('httpMetadata'|'customMetadata')[]

---@class R2Objects
---@field objects R2Object[]
---@field truncated boolean
---@field cursor? string
---@field delimitedPrefixes string[]

---@class R2MultipartUpload
---@field key string
---@field uploadId string
local R2MultipartUpload = {}

---@param partNumber integer
---@param value string|ArrayBuffer|Uint8Array|ReadableStream|Blob
---@return { partNumber: integer, etag: string }
function R2MultipartUpload:uploadPart(partNumber, value) end

---@param parts { partNumber: integer, etag: string }[]
---@return R2Object
function R2MultipartUpload:complete(parts) end

function R2MultipartUpload:abort() end

---@class R2Bucket
local R2Bucket = {}

---@param key string
---@return R2Object?
function R2Bucket:head(key) end

---The object and its body, or nil when there is none. A failed onlyIf gives the R2Object without a body.
---@param key string
---@param options? R2GetOptions
---@return R2ObjectBody?
function R2Bucket:get(key, options) end

---The object written. With onlyIf, nil when the condition fails, which this type doesn't show, as in workers-types.
---@param key string
---@param value string|ArrayBuffer|Uint8Array|ReadableStream|Blob|nil
---@param options? R2PutOptions
---@return R2Object
function R2Bucket:put(key, value, options) end

---@param keys string|string[]
function R2Bucket:delete(keys) end

---@param options? R2ListOptions
---@return R2Objects
function R2Bucket:list(options) end

---@param key string
---@param options? R2PutOptions
---@return R2MultipartUpload
function R2Bucket:createMultipartUpload(key, options) end

---@param key string
---@param uploadId string
---@return R2MultipartUpload
function R2Bucket:resumeMultipartUpload(key, uploadId) end

---@class DurableObjectId
---@field name string?
local DurableObjectId = {}

---@return string
function DurableObjectId:toString() end

---@param other DurableObjectId
---@return boolean
function DurableObjectId:equals(other) end

---A Durable Object's stub: fetch, or call its methods by RPC, as stub:increment(1).
---@class DurableObjectStub: Fetcher
---@field id DurableObjectId
---@field name string?

---@class DurableObjectNamespace
local DurableObjectNamespace = {}

---@param name string
---@return DurableObjectId
function DurableObjectNamespace:idFromName(name) end

---@param id string
---@return DurableObjectId
function DurableObjectNamespace:idFromString(id) end

---@param options? { jurisdiction?: string }
---@return DurableObjectId
function DurableObjectNamespace:newUniqueId(options) end

---@param id DurableObjectId
---@param options? { locationHint?: string }
---@return DurableObjectStub
function DurableObjectNamespace:get(id, options) end

---The stub of the object with this name: get(idFromName(name)).
---@param name string
---@param options? { locationHint?: string }
---@return DurableObjectStub
function DurableObjectNamespace:getByName(name, options) end

---@param name string
---@return DurableObjectNamespace
function DurableObjectNamespace:jurisdiction(name) end

---@class DurableObjectState
---@field id DurableObjectId
---@field storage DurableObjectStorage
local DurableObjectState = {}

---@param promise any
function DurableObjectState:waitUntil(promise) end

---Runs fn with no other events delivered to the object until it returns.
---@param fn fun(): any
---@return any
function DurableObjectState:blockConcurrencyWhile(fn) end

---Accepts a WebSocket as hibernatable: its events call the object's webSocketMessage and webSocketClose.
---@param ws WebSocket
---@param tags? string[]
function DurableObjectState:acceptWebSocket(ws, tags) end

---@param tag? string
---@return WebSocket[]
function DurableObjectState:getWebSockets(tag) end

---@param ws WebSocket
---@return string[]
function DurableObjectState:getTags(ws) end

---Answers a hibernatable WebSocket's matching request itself, without waking the object.
---@param pair? JsObject a WebSocketRequestResponsePair, or nil to stop
function DurableObjectState:setWebSocketAutoResponse(pair) end

---@class DurableObjectListOptions
---@field start? string
---@field startAfter? string
---@field prefix? string
---@field reverse? boolean
---@field limit? integer

---@class DurableObjectStorage
---@field sql SqlStorage
local DurableObjectStorage = {}

---A key's value, or nil; given a list of keys, a Map of those found, which pairs iterates.
---@param key string|string[]
---@return any
function DurableObjectStorage:get(key) end

---@param key string|table<string, any>
---@param value? any
function DurableObjectStorage:put(key, value) end

---@param key string|string[]
---@return boolean|integer
function DurableObjectStorage:delete(key) end

function DurableObjectStorage:deleteAll() end

---The keys and values in order, as a Map that pairs iterates.
---@param options? DurableObjectListOptions
---@return table<string, any>
function DurableObjectStorage:list(options) end

---@return number?
function DurableObjectStorage:getAlarm() end

---@param time number milliseconds since the epoch
function DurableObjectStorage:setAlarm(time) end

function DurableObjectStorage:deleteAlarm() end

---@param fn fun(txn: DurableObjectStorage): any
---@return any
function DurableObjectStorage:transaction(fn) end

---@class SqlStorage
---@field databaseSize integer
local SqlStorage = {}

---@param query string
---@param ... any the query's ? parameters
---@return SqlStorageCursor
function SqlStorage:exec(query, ...) end

---@class SqlStorageCursor
---@field columnNames string[]
---@field rowsRead integer
---@field rowsWritten integer
local SqlStorageCursor = {}

---@return table<string, any>[]
function SqlStorageCursor:toArray() end

---The one row the query gives, raising an error when it gives none or more.
---@return table<string, any>
function SqlStorageCursor:one() end

---@class QueueSendOptions
---@field contentType? 'json'|'text'|'bytes'|'v8'
---@field delaySeconds? integer

---@class Queue
local Queue = {}

---@param body any
---@param options? QueueSendOptions
function Queue:send(body, options) end

---@param messages { body: any, contentType?: string, delaySeconds?: integer }[]
---@param options? { delaySeconds?: integer }
function Queue:sendBatch(messages, options) end

---A service binding, the static assets binding and the like: fetch, or call a WorkerEntrypoint's methods by RPC.
---@class Fetcher
---@field [string] any
local Fetcher = {}

---@param input RequestInfo
---@param init? RequestInit
---@return Response
function Fetcher:fetch(input, init) end

---@param address string|{ hostname: string, port: integer }
---@param options? { secureTransport?: 'off'|'on'|'starttls', allowHalfOpen?: boolean }
---@return Socket
function Fetcher:connect(address, options) end

---@class AnalyticsEngineDataPoint
---@field indexes? string[]
---@field doubles? number[]
---@field blobs? (string|ArrayBuffer|nil)[]

---@class AnalyticsEngineDataset
local AnalyticsEngineDataset = {}

---@param point AnalyticsEngineDataPoint
function AnalyticsEngineDataset:writeDataPoint(point) end

---@class Ai
---@field [string] any
local Ai = {}

---Runs a Workers AI model: env.AI:run('@cf/meta/llama-3.1-8b-instruct', { prompt = 'Hello' })
---@param model string
---@param inputs table
---@param options? table
---@return any
function Ai:run(model, inputs, options) end

---@class VectorizeVector
---@field id string
---@field values number[]
---@field namespace? string
---@field metadata? table

---@class VectorizeMatches
---@field matches { id: string, score: number, values?: number[], metadata?: table }[]
---@field count integer

---@class VectorizeIndex
local VectorizeIndex = {}

---@param vector number[]
---@param options? { topK?: integer, namespace?: string, returnValues?: boolean, returnMetadata?: boolean|string, filter?: table }
---@return VectorizeMatches
function VectorizeIndex:query(vector, options) end

---@param vectors VectorizeVector[]
---@return table
function VectorizeIndex:insert(vectors) end

---@param vectors VectorizeVector[]
---@return table
function VectorizeIndex:upsert(vectors) end

---@param ids string[]
---@return VectorizeVector[]
function VectorizeIndex:getByIds(ids) end

---@param ids string[]
---@return table
function VectorizeIndex:deleteByIds(ids) end

---@return table
function VectorizeIndex:describe() end

---@class Hyperdrive
---@field connectionString string
---@field host string
---@field port integer
---@field user string
---@field password string
---@field database string
local Hyperdrive = {}

---@return Socket
function Hyperdrive:connect() end

---@class WorkflowInstance
---@field id string
local WorkflowInstance = {}

---@return { status: string, error?: string, output?: any }
function WorkflowInstance:status() end

function WorkflowInstance:pause() end

function WorkflowInstance:resume() end

function WorkflowInstance:terminate() end

function WorkflowInstance:restart() end

---@param event { type: string, payload?: any }
function WorkflowInstance:sendEvent(event) end

---@class Workflow
local Workflow = {}

---@param options? { id?: string, params?: any }
---@return WorkflowInstance
function Workflow:create(options) end

---@param batch { id?: string, params?: any }[]
---@return WorkflowInstance[]
function Workflow:createBatch(batch) end

---@param id string
---@return WorkflowInstance
function Workflow:get(id) end

---@class WorkflowEvent
---@field payload any
---@field timestamp JsObject a Date
---@field instanceId string

---@class WorkflowStepConfig
---@field retries? { limit: integer, delay: string|integer, backoff?: 'constant'|'linear'|'exponential' }
---@field timeout? string|integer

---@class WorkflowStep
local WorkflowStep = {}

---step.do in JavaScript: runs fn once, retrying it on failure, and returns its result, which is kept across restarts.
---@param name string
---@param config WorkflowStepConfig|fun(): any
---@param fn? fun(): any
---@return any
function WorkflowStep:do_(name, config, fn) end

---@param name string
---@param duration string|integer such as '1 hour', or milliseconds
function WorkflowStep:sleep(name, duration) end

---@param name string
---@param timestamp number|JsObject milliseconds since the epoch, or a Date
function WorkflowStep:sleepUntil(name, timestamp) end

---@param name string
---@param options { type: string, timeout?: string|integer }
---@return { payload: any, timestamp: JsObject, type: string }
function WorkflowStep:waitForEvent(name, options) end

---@class SendEmail
local SendEmail = {}

---@param message JsObject an EmailMessage from require('cloudflare:email'), or the message as a table
---@return { messageId: string }
function SendEmail:send(message) end

---@class RateLimit
local RateLimit = {}

---@param options { key: string }
---@return { success: boolean }
function RateLimit:limit(options) end

---@class WorkerVersionMetadata
---@field id string
---@field tag string
---@field timestamp string

---@class DispatchNamespace
local DispatchNamespace = {}

---@param name string
---@param args? table
---@param options? table
---@return Fetcher
function DispatchNamespace:get(name, args, options) end

---@class SecretsStoreSecret
local SecretsStoreSecret = {}

---@return string
function SecretsStoreSecret:get() end

---@class Pipeline
local Pipeline = {}

---@param records table[]
function Pipeline:send(records) end

---@class ImagesBinding
---@field [string] any

---@class OidcTokenBinding
local OidcTokenBinding = {}

---Returns a newly signed OIDC JWT for the binding's configured audience.
---@return string
function OidcTokenBinding:getToken() end

---@class AwsCredentialBindingRequest
---@field method string
---@field protocol string
---@field hostname string
---@field port? integer
---@field path string
---@field query? table<string, string|string[]>
---@field headers table<string, string>
---@field body? string|JsObject|ReadableStream

---@class AwsCredentialBindingResponse
---@field statusCode integer
---@field headers table<string, string>
---@field body? ReadableStream

---@class AwsCredentialBinding
local AwsCredentialBinding = {}

---@param input string|Request|URL
---@param init? RequestInit
---@return Response
function AwsCredentialBinding:fetch(input, init) end

---@param request AwsCredentialBindingRequest
---@return { response: AwsCredentialBindingResponse }
function AwsCredentialBinding:handle(request) end

---@class GcpCredentialBinding
local GcpCredentialBinding = {}

---@param input string|Request|URL
---@param init? RequestInit
---@return Response
function GcpCredentialBinding:fetch(input, init) end

---@class AnthropicCredentialBinding
local AnthropicCredentialBinding = {}

---@param input string|Request|URL
---@param init? RequestInit
---@return Response
function AnthropicCredentialBinding:fetch(input, init) end

---@class OpenAiCredentialBinding
local OpenAiCredentialBinding = {}

---@param input string|Request|URL
---@param init? RequestInit
---@return Response
function OpenAiCredentialBinding:fetch(input, init) end
