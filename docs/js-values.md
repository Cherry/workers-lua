# JavaScript values

JavaScript objects reach Lua as references, and you use them much as you would in JavaScript:

```lua
local js = require('js')

request.method                        -- properties read as fields
request.headers:get('user-agent')     -- methods are called with : (or .)
local body = request:json()           -- a returned promise is waited on: body is the parsed object
body.items[1]                         -- JavaScript arrays are indexed from 1, and # is their length
for key, value in pairs(body) do end  -- pairs and ipairs work on JavaScript values
env.DB:prepare('SELECT * FROM users WHERE id = ?'):bind(id):first()
step:do_('fetch', fn)                 -- a name that is a Lua keyword takes a trailing _ (do_, end_, then_)

local url = js.new(js.global.URL, request.url)  -- new URL(request.url)
js.global.console.log('hi')                     -- globalThis
```

## Conversions

| Lua | JavaScript |
| --- | --- |
| `nil` | `undefined` |
| boolean, number, string | boolean, number, string (Lua strings are decoded as UTF-8) |
| table | an array if it is a sequence `{1, 2, 3}`, otherwise an object. Copied, not shared |
| function | a JavaScript function that calls the Lua function |
| JavaScript object | stays a reference: the same object goes back |

Coming the other way, both `undefined` and `null` become `nil`. To send a `null`, pass `js.null`.

Numbers:

- A whole JavaScript number up to 2^53 in size arrives as a Lua integer. Anything else, including `-0`, arrives as a float.
- A Lua integer beyond 2^53 becomes the nearest JavaScript number.

## Iterating

`pairs` and `ipairs` work on objects, arrays, `Headers`, `Map`s, iterators and the like. Two things differ from Lua tables:

- A loop goes over the entries the value had when the loop started, so changes made during the loop don't show up in it.
- `ipairs` covers the whole array, the same length `#` reports. A `null` element comes out as `nil`, and the loop carries on past it.

## The js module

| | |
| --- | --- |
| `js.global` | `globalThis` |
| `js.new(Ctor, ...)` | `new Ctor(...)` |
| `js.await(promise)` | waits for a promise you hold (calls already wait for theirs) |
| `js.nowait(fn, ...)` | calls `fn` and returns its promise without waiting, to hand to `ctx:waitUntil()` or `Promise.all` |
| `js.spawn(fn, ...)` | runs a Lua function concurrently, returning a promise of its result |
| `js.call(fn, this, ...)` | calls `fn` with an explicit `this` |
| `js.null` | JavaScript's `null` |
| `js.array(t)` | marks a table to convert to an array, even when empty or with holes (which become `undefined`) |
| `js.tojs(value)` / `js.tolua(value)` | converts deeply in either direction (`tolua` turns arrays and plain objects into tables, marking arrays as `js.array` does so they go back as arrays; `null` and `undefined` become `nil`) |
| `js.tobytes(s)` / `js.frombytes(buffer)` | a Lua string to a `Uint8Array`, and a buffer, typed array or `Blob` (waiting on its bytes) back to a Lua string, byte for byte |
| `js.typeof(v)`, `js.instanceof(v, Ctor)`, `js.isvalue(v)` | type checks |

## Methods and this

A method remembers the object it was read from, so these all call it with `this = obj`:

```lua
obj:method(x)
obj.method(x)
pcall(obj.method, obj, x)

local log = js.global.console.log  -- a method saved in a local still works
log('hi')
```

`obj:method(x)` is Lua for `obj.method(obj, x)`, so when a call's first argument is the object the method was read from, that argument is dropped. That's why the `pcall` line works.

The catch is that you can't pass an object to its own method that way. Use `js.call` for that:

```lua
js.call(obj.method, obj, obj) -- obj.method(obj) in JavaScript
```

## Keyword names

`step:do_(...)` calls `step.do`, since `do` is a Lua keyword. The underscore form always maps to the keyword, so a JavaScript property literally named `do_` can't be read by that name.

## Runtime modules

`require` also loads `cloudflare:workers`, `cloudflare:sockets` and `cloudflare:email`:

```lua
local connect = require('cloudflare:sockets').connect
local socket = connect({ hostname = 'example.com', port = 443 })
```

`cloudflare:email` is imported only when your sources mention it.

## npm packages

`require('npm:<name>')` loads an npm package your project has installed:

```lua
local toml = require('npm:smol-toml')

local config = toml.parse('port = 8080') -- config.port is 8080
```

The name is whatever you'd write after `from` in JavaScript, so `npm:@scope/name` and `npm:name/subpath` work too.

You get the module's exports as fields. A default export is the field `default`:

```lua
local postgres = require('npm:postgres').default
```

A few things to know:

- The build finds these by reading your sources, so the name must be a literal string. `require('npm:' .. name)` finds nothing.
- The build writes the imports to `build/packages.js`, and wrangler bundles the packages when it bundles your Worker.
- A package doesn't exist while the build loads your main module, so require it wherever you like but use it inside handlers. Using it at the top level is one of the things that [stops the build loading your main module](handlers.md#when-the-build-cant-load-your-main-module).
- A package that needs Node's modules needs the `nodejs_compat` compatibility flag, as it would in a JavaScript Worker.
- Your editor knows nothing about a package's types.

The [hono example](../examples/hono) is an app built on a package, creating it in the first request.

A class is made with `js.new`, and a method that returns a promise returns its value:

```lua
local js = require('js')
local pg = require('npm:pg')

local client = js.new(pg.Client, { connectionString = env.HYPERDRIVE.connectionString })
client:connect()
local result = client:query('SELECT title FROM posts WHERE slug = $1', { slug })
local title = result.rows[1].title
```

## HTMLRewriter

`HTMLRewriter` is a global, and its handlers are tables of Lua functions:

```lua
local rewriter = js.new(js.global.HTMLRewriter)
rewriter:on('a[href]', {
	element = function(element)
		element:setAttribute('rel', 'noopener')
	end,
})
rewriter:onDocument({
	-- end is a Lua keyword, so the key is written as a string
	['end'] = function(document)
		document:append('<!-- rewritten -->', { html = true })
	end,
})
return rewriter:transform(response)
```

A handler can wait, on a binding or a fetch, and the page streams on when it returns. The [html-rewriter example](../examples/html-rewriter) does that for an include read from KV.
