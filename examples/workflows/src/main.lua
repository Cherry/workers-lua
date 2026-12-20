-- A Workflow that takes an order to payment: priced, held for approval when it is large, then charged. Each step runs
-- once and its result is kept, so an instance that restarts picks up after the last step it finished
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

-- orders that cost more than this wait for someone to approve them
local APPROVAL_OVER = 100

local Order = worker.WorkflowEntrypoint()

-- event.payload is the params the instance was created with
function Order:run(event, step)
	local order = event.payload

	-- step:do_ is step.do, since do is a Lua keyword
	local total = step:do_('price the order', function()
		local sum = 0
		for _, item in ipairs(order.items) do
			sum = sum + item.price * item.quantity
		end
		return sum
	end)

	local approvedBy
	if total > APPROVAL_OVER then
		-- the instance stops here, using nothing, until POST /orders/:id/approve sends the event
		local approval = step:waitForEvent('wait for approval', { type = 'approval', timeout = '1 hour' })
		approvedBy = approval.payload.by
	end

	step:sleep('leave time to cancel', '1 second')

	-- a step that raises an error runs again, as its retries say
	local retries = { limit = 3, delay = '1 second', backoff = 'exponential' }
	local receipt = step:do_('charge', { retries = retries, timeout = '30 seconds' }, function()
		return 'receipt-' .. event.instanceId
	end)

	return { total = total, approvedBy = approvedBy, receipt = receipt }
end

-- The instance a route names, or nil: get raises an error for an id that was never created
local function find(route)
	local orders = route.env.ORDERS
	local ok, instance = pcall(orders.get, orders, route.params.id)
	if ok then
		return instance
	end
	return nil
end

-- POST /orders starts an instance, such as { "items": [{ "price": 20, "quantity": 2 }] }
router:post('/orders', function(request, route)
	local instance = route.env.ORDERS:create({ params = request:json() })
	return Response.json({ id = instance.id }, { status = 202 })
end)

-- GET /orders/:id is its status, with what run returned as its output once it is complete
router:get('/orders/:id', function(_, route)
	local instance = find(route)
	if not instance then
		return Response.json({ error = 'no such order' }, { status = 404 })
	end
	return Response.json(instance:status())
end)

-- POST /orders/:id/approve, with the approver's name as its body, lets a waiting order go on
router:post('/orders/:id/approve', function(request, route)
	local instance = find(route)
	if not instance then
		return Response.json({ error = 'no such order' }, { status = 404 })
	end
	instance:sendEvent({ type = 'approval', payload = { by = request:text() } })
	return Response.new(nil, { status = 202 })
end)

---@type worker.Handlers
local handlers = {
	fetch = router.fetch,
	Order = Order,
}

return handlers
