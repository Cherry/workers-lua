# JavaScript values

```lua
local js = require('js')

request.method                        -- properties read as fields
request.headers:get('user-agent')     -- methods are called with : (or .)
local body = request:json()           -- a returned promise is waited on: body is the parsed object
body.items[1]                         -- JavaScript arrays are indexed from 1, and # is their length
for key, value in pairs(body) do end  -- objects, arrays, Headers, Maps, iterators and the like iterate with
                                      -- pairs/ipairs, over the entries they had when the loop started (ipairs
                                      -- goes over all of an array, giving nil for null, as # counts it)
env.DB:prepare('SELECT * FROM users WHERE id = ?'):bind(id):first()
step:do_('fetch', fn)                 -- a name that is a Lua keyword takes a trailing _ (do_, end_, then_)

local url = js.new(js.global.URL, request.url)  -- new URL(request.url)
js.global.console.log('hi')                     -- globalThis
```

| Lua | JavaScript |
| --- | --- |
| `nil` | `undefined` (and `null` becomes `nil`; pass `js.null` for `null`) |
| boolean, number, string | boolean, number, string (Lua strings are decoded as UTF-8) |
| table | an array if it is a sequence `{1, 2, 3}`, otherwise an object. Copied, not shared |
| function | a JavaScript function that calls the Lua function |
| JavaScript object | stays a reference: the same object goes back |

Whole numbers up to 2^53 in size arrive as Lua integers, others (and `-0`) as floats. A Lua integer beyond 2^53 becomes the nearest JavaScript number.

The `js` module:

| | |
| --- | --- |
| `js.global` | `globalThis` |
| `js.new(Ctor, ...)` | `new Ctor(...)` |
| `js.await(promise)` | waits for a promise you hold (calls wait for theirs already) |
| `js.nowait(fn, ...)` | calls `fn` and returns its promise without waiting, to hand to `ctx:waitUntil()` or `Promise.all` |
| `js.spawn(fn, ...)` | runs a Lua function concurrently, returning a promise of its result |
| `js.call(fn, this, ...)` | calls `fn` with an explicit `this` |
| `js.null` | JavaScript's `null` |
| `js.array(t)` | marks a table to convert to an array, even when empty or with holes (which become `undefined`) |
| `js.tojs(value)` / `js.tolua(value)` | converts deeply in either direction (`tolua` turns arrays and plain objects into tables, marking arrays as `js.array` does so they go back as arrays; `null` and `undefined` become `nil`) |
| `js.tobytes(s)` / `js.frombytes(buffer)` | a Lua string to a `Uint8Array`, and a buffer, typed array or `Blob` (waiting on its bytes) back to a Lua string, byte for byte |
| `js.typeof(v)`, `js.instanceof(v, Ctor)`, `js.isvalue(v)` | type checks |

A method's receiver is the object it was read from, so `obj:method(x)` and `obj.method(x)` both call it with `this = obj`, and a method saved in a local (`local log = console.log`) still works. Since `obj:method(x)` passes `obj` again as the first argument, a call whose first argument is the object it was read from drops that argument, as `pcall(obj.method, obj, x)` needs; to pass an object to its own method, use `js.call(obj.method, obj, obj)`. Since a property named like a Lua keyword always maps to the keyword, a JavaScript property literally named `do_` can't be read by that name.

`require('cloudflare:workers')`, `require('cloudflare:sockets')` and `require('cloudflare:email')` give Lua those modules, such as `require('cloudflare:sockets').connect`. `cloudflare:email` is imported only when your sources mention it.
