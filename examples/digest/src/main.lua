-- Web Crypto from Lua: hashing a body as it streams in, verifying HMAC-signed webhooks, and random identifiers
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local crypto = js.global.crypto
local router = Router.new()

-- POST /digest?algorithm=SHA-1 hashes the body chunk by chunk, so a large upload is never held in memory
router:post('/digest', function(request, route)
	local algorithm = route.query.algorithm or 'SHA-256'
	local ok, digester = pcall(js.new, crypto.DigestStream, algorithm)
	if not ok then
		return Response.text('Unsupported algorithm ' .. algorithm, { status = 400 })
	end
	if request.body then
		request.body:pipeTo(digester)
	else
		digester:getWriter():close()
	end
	-- digest is a property holding a promise, which js.await waits for
	local digest = js.frombytes(js.await(digester.digest))
	return Response.json({ algorithm = algorithm, hex = worker.hex.encode(digest), base64 = worker.base64.encode(digest) })
end)

-- A webhook signed like GitHub's: x-signature is 'sha256=' and the hex HMAC of the body with a shared secret
router:post('/webhook', function(request, route)
	local body = request:text()
	local expected = 'sha256=' .. worker.hex.encode(worker.crypto.hmac('sha256', route.env.WEBHOOK_SECRET, body))
	local given = request.headers:get('x-signature') or ''
	-- compares in constant time, so the response time doesn't reveal how much of a forged signature was right
	if not worker.crypto.equal(given, expected) then
		return Response.json({ error = 'Invalid signature' }, { status = 401 })
	end
	local event = worker.json.decode(body)
	return Response.json({ received = event.action })
end)

router:get('/random', function()
	return Response.json({
		uuid = worker.crypto.randomUUID(),
		-- 32 random bytes as URL-safe base64, for session ids and API tokens
		token = worker.base64.encode(worker.crypto.randomBytes(32), true),
	})
end)

return router
