-- A Queue's producer and consumer in one Worker: requests queue jobs, and the queue handler works through them in
-- batches, acknowledging each job that succeeds and retrying the ones that fail
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

-- POST /jobs queues one job, such as { "id": "a", "text": "hello" }
router:post('/jobs', function(request, route)
	local job = request:json()
	route.env.JOBS:send(job)
	return Response.json({ queued = 1 }, { status = 202 })
end)

-- POST /jobs/batch queues an array of jobs in one call
router:post('/jobs/batch', function(request, route)
	local messages = {}
	for _, job in ipairs(request:json()) do
		messages[#messages + 1] = { body = job }
	end
	route.env.JOBS:sendBatch(messages)
	return Response.json({ queued = #messages }, { status = 202 })
end)

router:get('/results/:id', function(_, route)
	local result = route.env.RESULTS:get(route.params.id, 'json')
	if result == nil then
		return Response.json({ status = 'pending' }, { status = 404 })
	end
	return Response.json(result)
end)

-- The work itself; failTimes makes a job fail its first attempts, to show retries
local function process(job, attempts, env)
	if type(job.text) ~= 'string' then
		error('job ' .. tostring(job.id) .. ' has no text')
	end
	if attempts <= (job.failTimes or 0) then
		error('job ' .. job.id .. ' failed on attempt ' .. attempts)
	end
	env.RESULTS:put(job.id, worker.json.encode({ text = job.text:upper(), attempts = attempts }))
end

---@type worker.Handlers
local handlers = {
	fetch = router.fetch,

	queue = function(batch, env)
		for _, message in ipairs(batch.messages) do
			local ok, err = pcall(process, message.body, message.attempts, env)
			if ok then
				message:ack()
			else
				-- only this message is delivered again; the rest of the batch stays acknowledged
				print('retrying ' .. message.id .. ': ' .. tostring(err))
				message:retry()
			end
		end
	end,
}

return handlers
