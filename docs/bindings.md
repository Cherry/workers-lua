# Bindings

A binding is declared in your wrangler config and arrives on `env`, the same as in a JavaScript Worker. You use it as the Workers docs show, with two differences:

- Methods are called with `:`.
- A method that returns a promise in JavaScript returns its value in Lua. There's no `await`.

`env` is a handler's second argument. In a route it's `route.env`, and in a class it's `self.env`.

## KV

```jsonc
"kv_namespaces": [{ "binding": "NOTES" }]
```

```lua
local notes = env.NOTES
notes:put('hello', 'Hello from KV', { expirationTtl = 3600, metadata = { author = 'ada' } })
local value = notes:get('hello')               -- a string, or nil when there's no such key
local settings = notes:get('settings', 'json') -- parsed: it reads like a table
local list = notes:list({ prefix = 'he' })     -- list.keys, list.list_complete and list.cursor
notes:delete('hello')
```

The [kv example](../examples/kv) has metadata, expiry, paging and streamed reads.

## D1

```jsonc
"d1_databases": [{ "binding": "DB", "database_name": "blog", "migrations_dir": "migrations" }]
```

```lua
local db = env.DB
local post = db:prepare('SELECT id, title FROM posts WHERE slug = ?'):bind(slug):first() -- a row, or nil
local result = db:prepare('SELECT slug, title FROM posts ORDER BY id DESC LIMIT ?'):bind(10):all()
for _, row in ipairs(result.results) do
	print(row.slug, row.title)
end
```

`db:batch({ statement, statement })` runs its statements in one transaction. The [d1 example](../examples/d1) has migrations, batches and constraint errors.

## R2

```jsonc
"r2_buckets": [{ "binding": "BUCKET", "bucket_name": "lua-files" }]
```

```lua
local bucket = env.BUCKET
bucket:put('docs/readme.txt', request.body, { httpMetadata = request.headers }) -- the body streams in
local object = bucket:get('docs/readme.txt') -- nil when there's no such object
local listed = bucket:list({ prefix = 'docs/' }) -- listed.objects and listed.truncated
bucket:delete('docs/readme.txt')
```

Return `Response.new(object.body)` to stream an object out. The [r2 example](../examples/r2) has ranges and conditional requests.

## Durable Objects

```jsonc
"durable_objects": { "bindings": [{ "name": "ROOMS", "class_name": "Room" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }]
```

```lua
local rooms = env.ROOMS
local room = rooms:get(rooms:idFromName('lobby'))
room:post('ada', 'hello') -- an RPC call to the class's post method
room:fetch(request)       -- or a request to its fetch handler
```

The class itself is a `worker.DurableObject()` that your main module returns, as [Handlers and exports](handlers.md#exports) shows. The [durable-objects example](../examples/durable-objects) has SQLite storage, alarms and hibernating WebSockets.

## Queues

```jsonc
"queues": {
	"producers": [{ "binding": "JOBS", "queue": "lua-jobs" }],
	"consumers": [{ "queue": "lua-jobs" }]
}
```

```lua
env.JOBS:send({ id = 'a', text = 'hello' })
env.JOBS:sendBatch({ { body = first }, { body = second } })
```

The consumer is the `queue` handler in your main module's table:

```lua
queue = function(batch, env)
	for _, message in ipairs(batch.messages) do
		local ok = pcall(process, message.body, env)
		if ok then
			message:ack()
		else
			message:retry() -- only this message is delivered again
		end
	end
end
```

The [queue example](../examples/queue) is a producer and a consumer in one Worker.

## Workflows

```jsonc
"workflows": [{ "name": "orders-lua", "binding": "ORDERS", "class_name": "Order" }]
```

```lua
local instance = env.ORDERS:create({ params = { items = items } })
local id = instance.id

local found = env.ORDERS:get(id) -- raises an error for an id that was never created
local status = found:status()    -- status.status, and status.output once it is complete
found:sendEvent({ type = 'approval', payload = { by = 'ada' } })
```

The class is a `worker.WorkflowEntrypoint()` that your main module returns. Its `run` gets the event and a step:

```lua
function Order:run(event, step)
	-- step:do_ is step.do, since do is a Lua keyword
	local total = step:do_('price the order', function()
		return price(event.payload.items)
	end)
	local approval = step:waitForEvent('wait for approval', { type = 'approval', timeout = '1 hour' })
	step:sleep('leave time to cancel', '1 minute')
	local receipt = step:do_('charge', { retries = { limit = 3, delay = '1 second' } }, function()
		return charge(total)
	end)
	return { receipt = receipt, approvedBy = approval.payload.by }
end
```

The [workflows example](../examples/workflows) is this, whole. In local dev an instance that is waiting for an event reports its status as `running`.

## Service bindings

```jsonc
"services": [
	{ "binding": "SERVER", "service": "rpc-server-lua" },
	{ "binding": "CALCULATOR", "service": "rpc-server-lua", "entrypoint": "Calculator" }
]
```

```lua
local sum = env.SERVER:add(2, 3)               -- a function in the other Worker's main table
local quotient = env.CALCULATOR:divide(10, 4)  -- a method of its Calculator entrypoint
```

[rpc-server](../examples/rpc-server) and [rpc-client](../examples/rpc-client) are the two sides of this.

## AI and Vectorize

```jsonc
"ai": { "binding": "AI" },
"vectorize": [{ "binding": "DOCS", "index_name": "docs" }]
```

```lua
local answer = env.AI:run('@cf/meta/llama-3.1-8b-instruct', { prompt = 'Why is the sky blue?' })
print(answer.response)

-- embed a sentence, store it, then find what is nearest to it
local embedding = env.AI:run('@cf/baai/bge-base-en-v1.5', { text = { 'Lua on Workers' } })
local vector = embedding.data[1] -- a JavaScript array is indexed from 1, as a table is
env.DOCS:upsert({ { id = 'intro', values = vector, metadata = { title = 'Introduction' } } })

local found = env.DOCS:query(vector, { topK = 3, returnMetadata = 'all' })
for _, match in ipairs(found.matches) do
	print(match.id, match.score, match.metadata.title)
end
```

Both call your Cloudflare account, in `wrangler dev` too, so the tests in this repo don't run them.

## Federated credentials and OIDC tokens

```jsonc
"federated_credentials": [
	{ "binding": "AWS", "provider": "aws", "role_arn": "arn:aws:iam::123456789012:role/worker", "region": "us-east-1" },
	{ "binding": "CLAUDE", "provider": "anthropic", "rule_id": "<rule id>" }
],
"oidc_tokens": [
	{ "binding": "API_TOKEN", "audience": "https://api.example.com" }
]
```

```lua
-- Federated credentials sign or authenticate the request outside the Worker; the Worker never sees the token
local s3 = env.AWS:fetch('https://my-bucket.s3.us-east-1.amazonaws.com/hello.txt')
local claude = env.CLAUDE:fetch('https://api.anthropic.com/v1/messages', { method = 'POST', body = payload })

-- OIDC tokens return a short-lived JWT for the binding's configured audience
local jwt = env.API_TOKEN:getToken()
local api = worker.fetch('https://api.example.com/data', {
	headers = { authorization = 'Bearer ' .. jwt },
})
```

`federated_credentials` supports `aws`, `gcp`, `anthropic` and `openai`, each typed with its provider's binding class in `env.lua`.

## Smaller bindings

```jsonc
"ratelimits": [{ "name": "LIMITER", "namespace_id": "1001", "simple": { "limit": 100, "period": 60 } }],
"analytics_engine_datasets": [{ "binding": "EVENTS", "dataset": "events" }],
"secrets_store_secrets": [{ "binding": "TOKEN", "store_id": "<store id>", "secret_name": "token" }],
"version_metadata": { "binding": "VERSION" }
```

```lua
if not env.LIMITER:limit({ key = clientAddress }).success then
	return Response.text('Slow down', { status = 429 })
end

env.EVENTS:writeDataPoint({ indexes = { 'checkout' }, blobs = { request.method }, doubles = { 1 } })

local token = env.TOKEN:get()   -- a Secrets Store secret is read with get, unlike a secret on env
local deployed = env.VERSION.id -- and .tag and .timestamp
```

## Vars, secrets and static assets

Vars and secrets are strings on `env`:

```lua
local greeting = 'Hello from ' .. env.GREETING_FROM
```

A static assets binding fetches a file: `env.ASSETS:fetch(request)`. The [static-assets example](../examples/static-assets) serves a single-page app that way.

## Everything else

Any other binding works the same way, since `env` holds the JavaScript objects themselves. Two things to know for all of them:

- A table you pass is copied into a JavaScript object or array, and what comes back is a reference to a JavaScript value. [JavaScript values](js-values.md) has the rules.
- A rejected promise raises a Lua error. Catch it with `pcall`:

```lua
local ok, err = pcall(notes.put, notes, key, value, { expirationTtl = 5 }) -- KV's minimum is 60 seconds
if not ok then
	return Response.text(tostring(err), { status = 400 })
end
```

Each build writes an `Env` class with a field for every binding, so your editor knows them. See [Types](types.md).

A binding you use through a JavaScript library, such as Hyperdrive with a Postgres driver, needs the library [required as an npm package](js-values.md#npm-packages).
