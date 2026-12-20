# The worker module

```lua
local worker = require('worker')

worker.Response.new(body, init)      -- new Response(body, init); Lua strings are sent as bytes
worker.Response.text(text, init)     -- with content-type text/plain
worker.Response.html(html, init)     -- with content-type text/html
worker.Response.json(value, init)    -- the value as JSON, with content-type application/json
worker.Response.redirect(url, status)
worker.Response.error(message, status)
worker.Response.stream(function(write) write('chunk') end, init) -- streamed as the function writes
worker.Response.websocket(client)    -- the 101 response that hands a WebSocket's client end to the browser

worker.fetch(url, init)              -- fetch(), waiting for the response headers
for chunk in worker.chunks(request.body) do end -- a stream's chunks as Lua strings
local client, server = worker.websocket()      -- a WebSocketPair's two ends
worker.json.encode(value, indent)    -- JSON.stringify
worker.json.decode(text)             -- JSON.parse, into Lua tables
worker.query(request.url)            -- the query string's parameters, as a table
worker.form(request)                 -- a form's fields (strings, or File objects for uploads)
worker.cookies.parse(request)        -- the Cookie header, as a table
worker.cookies.serialize('id', value, { path = '/', httpOnly = true, secure = true, sameSite = 'Lax', maxAge = 3600 })
worker.base64.encode(s, urlsafe) / worker.base64.decode(s, urlsafe)
worker.hex.encode(s) / worker.hex.decode(s)
worker.crypto.digest('sha256', data) -- md5, sha1, sha256, sha384 or sha512
worker.crypto.hmac('sha256', key, data)
worker.crypto.pbkdf2(password, salt, iterations, length, 'sha256')
worker.crypto.randomBytes(16) / worker.crypto.randomUUID()
worker.crypto.equal(a, b)            -- compares in constant time, for secrets
worker.password.hash(password) / worker.password.verify(password, stored) -- salted PBKDF2-SHA256
worker.sleep(ms)
local a, b = worker.all(fnA, fnB)    -- runs functions concurrently and returns their results
ctx:waitUntil(worker.spawn(fn))      -- background work after the response
```

`init` is a table such as `{ status = 404, headers = { ['cache-control'] = 'no-store' } }`. Digests, HMACs and random bytes are Lua strings of raw bytes; encode them with `worker.hex` or `worker.base64`.

- `worker.query` takes a URL, a path or a query string. A URL or path without a `?` has no parameters; other text is read as a query string itself, such as a form-encoded body.
- `worker.cookies.serialize` escapes the value. A name that isn't a valid cookie name, or a `path`, `domain` or `sameSite` holding a `;` or a control character, raises an error rather than write a header with attributes you didn't set.
- `worker.password.hash` uses 100,000 iterations of PBKDF2-SHA256, the most Workers' Web Crypto allows, which is below what OWASP recommends for PBKDF2 today (600,000). The stored string records the iteration count, so `verify` keeps working if that changes. For stronger hashing, call a service that runs Argon2 or scrypt.
- `math.random` is seeded from the runtime's random source in each isolate, but it isn't for secrets: use `worker.crypto.randomBytes` or `randomUUID`.
