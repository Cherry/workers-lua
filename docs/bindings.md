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
