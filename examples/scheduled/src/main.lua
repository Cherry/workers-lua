-- Cron Triggers: the scheduled handler runs on the schedules in wrangler.jsonc, here an uptime check every five
-- minutes and a daily job that prunes old results
local js = require('js')
local worker = require('worker')

local DAY = 24 * 60 * 60 * 1000

-- Fetches HEALTH_URL and records how it went, under a key that sorts by time
local function checkHealth(env, scheduledTime)
	local started = js.global.Date:now()
	local ok, response = pcall(worker.fetch, env.HEALTH_URL, { signal = js.global.AbortSignal.timeout(10000) })
	local result = { at = scheduledTime, up = ok and response.ok, status = ok and response.status or js.null }
	result.ms = js.global.Date:now() - started
	env.CHECKS:put(string.format('check:%015d', scheduledTime), worker.json.encode(result))
end

-- Deletes the checks older than a day, a page of keys at a time
local function prune(env, scheduledTime)
	local oldest = string.format('check:%015d', scheduledTime - DAY)
	local cursor
	repeat
		local page = env.CHECKS:list({ prefix = 'check:', cursor = cursor })
		for _, key in ipairs(page.keys) do
			if key.name < oldest then
				env.CHECKS:delete(key.name)
			end
		end
		cursor = page.cursor
	until page.list_complete
end

local jobs = {
	['*/5 * * * *'] = checkHealth,
	['0 3 * * *'] = prune,
}

---@type worker.Handlers
local handlers = {
	scheduled = function(controller, env)
		local job = jobs[controller.cron]
		if not job then
			error('no job for the schedule ' .. controller.cron, 0)
		end
		job(env, controller.scheduledTime)
	end,

	-- The recorded checks, newest first
	fetch = function(_, env)
		local page = env.CHECKS:list({ prefix = 'check:' })
		local checks = js.array()
		for i = #page.keys, 1, -1 do
			checks[#checks + 1] = env.CHECKS:get(page.keys[i].name, 'json')
		end
		return worker.Response.json({ checks = checks })
	end,
}

return handlers
