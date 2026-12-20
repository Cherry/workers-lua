-- Email Workers: an email handler that filters, auto-replies to and forwards incoming mail, and a fetch handler
-- that sends new mail through a send_email binding
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

local BLOCKED_DOMAINS = { ['spam.example'] = true }
local MAX_SIZE = 1024 * 1024

local function domainOf(address)
	return address:match('@([^@>]+)>?$') or ''
end

local function onEmail(message, env)
	-- rejecting tells the sending server the message wasn't delivered, with this reason
	if BLOCKED_DOMAINS[domainOf(message.from):lower()] then
		message:setReject('Mail from your domain is not accepted')
		return
	end
	if message.rawSize > MAX_SIZE then
		message:setReject('Messages over 1 MiB are not accepted')
		return
	end

	local subject = message.headers:get('subject') or ''
	if subject:lower():find('[support]', 1, true) then
		-- a reply goes back to the sender, threaded with their message
		message:reply({
			from = message.to,
			subject = 'Re: ' .. subject,
			text = 'Thanks for writing in. We will get back to you within a day.',
		})
	end
	message:forward(env.FORWARD_TO)
end

-- POST /send with { "to": "...", "subject": "...", "text": "..." } sends a message from SENDER
router:post('/send', function(request, route)
	local input = request:json()
	if type(input.to) ~= 'string' or type(input.subject) ~= 'string' then
		return Response.json({ error = 'to and subject are required' }, { status = 422 })
	end
	local email = route.env.EMAIL
	local ok, result = pcall(email.send, email, {
		from = { name = 'workers-lua', email = route.env.SENDER },
		to = input.to,
		subject = input.subject,
		text = input.text or '',
		html = input.html,
	})
	if not ok then
		-- the JavaScript Error the binding raised, such as for a recipient it doesn't allow
		---@cast result JsObject
		return Response.json({ error = result.message }, { status = 400 })
	end
	return Response.json({ messageId = result.messageId }, { status = 202 })
end)

return {
	fetch = router.fetch,
	email = onEmail,
}
