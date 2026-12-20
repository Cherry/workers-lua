-- The bindings that have no example of their own, each called as the Workers docs call it
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

router:get('/limit/:key', function(_, route)
	return Response.json(route.env.LIMITER:limit({ key = route.params.key }))
end)

router:post('/events', function(request, route)
	local url = request.url
	route.env.EVENTS:writeDataPoint({ indexes = { 'checkout' }, blobs = { request.method, url }, doubles = { 1, #url / 2 } })
	return Response.new(nil, { status = 204 })
end)

router:get('/secret', function(_, route)
	return Response.new(route.env.TOKEN:get())
end)

router:get('/version', function(_, route)
	local version = route.env.VERSION
	return Response.json({ id = version.id, tag = version.tag, timestamp = version.timestamp })
end)

router:get('/trace', function(_, route)
	local tracing = route.ctx.tracing
	local linked = tracing:startSpan('linked')
	local linkedContext = linked:spanContext()
	linked:end_()

	local activeMatches = false
	local result = tracing:startActiveSpan('work', function(span)
		span:setAttribute('step', 'start')
		span:setAttributes({ count = 2, ok = true })
		span:updateName('work-renamed')
		span:addLink({ context = linkedContext, attributes = { rel = 'previous' } })
		span:addLinks({ { context = linkedContext } })
		local beforeId = span:spanContext().spanId
		worker.sleep(1)
		local active = tracing:getActiveSpan()
		activeMatches = active ~= nil and active:spanContext().spanId == beforeId
		span:recordException('soft error')
		span:setStatus({ code = 'ok' })
		return 'done'
	end)

	local manual = tracing:startSpan('manual')
	local withMatches = tracing:withActiveSpan(manual, function()
		local active = tracing:getActiveSpan()
		return active ~= nil and active:spanContext().spanId == manual:spanContext().spanId
	end)
	manual:end_()

	local entered = tracing:enterSpan('entered', function(span)
		span:setStatus({ code = 'error', message = 'failed' })
		return 'entered-ok'
	end)

	return Response.json({
		hasContext = type(linkedContext.traceId) == 'string' and type(linkedContext.spanId) == 'string',
		activeAfterYield = activeMatches,
		withMatches = withMatches,
		result = result,
		entered = entered,
	})
end)

return { fetch = router.fetch }
