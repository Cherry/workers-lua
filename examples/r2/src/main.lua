-- A file store on R2: streamed uploads, downloads with ranges and conditional requests, listing and deleting
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local Headers = js.global.Headers
local router = Router.new()

-- GET /files?prefix=docs/ lists objects with their size and content type
router:get('/files', function(_, route)
	local listed = route.env.BUCKET:list({ prefix = route.query.prefix, include = { 'httpMetadata', 'customMetadata' } })
	local files = js.array()
	for _, object in ipairs(listed.objects) do
		files[#files + 1] = {
			key = object.key,
			size = object.size,
			contentType = object.httpMetadata.contentType,
			uploadedBy = object.customMetadata.uploadedBy,
		}
	end
	return Response.json({ files = files, truncated = listed.truncated })
end)

-- The request body streams into the bucket; its content-type and other HTTP headers are kept with the object
router:put('/files/*', function(request, route)
	local object = route.env.BUCKET:put(route.params['*'], request.body, {
		httpMetadata = request.headers,
		customMetadata = { uploadedBy = request.headers:get('x-uploaded-by') or 'anonymous' },
	})
	return Response.json({ key = object.key, size = object.size, etag = object.etag }, { status = 201 })
end)

-- Range and If-None-Match headers pass straight to R2, which answers with part of the object or none of its body
router:get('/files/*', function(request, route)
	local object = route.env.BUCKET:get(route.params['*'], { range = request.headers, onlyIf = request.headers })
	if object == nil then
		return Response.text('Not found', { status = 404 })
	end
	local headers = js.new(Headers)
	object:writeHttpMetadata(headers)
	headers:set('etag', object.httpEtag)
	headers:set('accept-ranges', 'bytes')
	if object.body == nil then
		-- onlyIf didn't match: the client's copy is current
		return Response.new(nil, { status = 304, headers = headers })
	end
	local status = 200
	local range = object.range
	if request.headers:has('range') and range then
		local last = range.offset + range.length - 1
		headers:set('content-range', string.format('bytes %d-%d/%d', range.offset, last, object.size))
		status = 206
	end
	return Response.new(object.body, { status = status, headers = headers })
end)

router:delete('/files/*', function(_, route)
	route.env.BUCKET:delete(route.params['*'])
	return Response.new(nil, { status = 204 })
end)

return router
