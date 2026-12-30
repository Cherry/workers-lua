# Limitations

## Waiting on promises

Lua can't wait on a promise in three places:

- In a callback that Lua's C library runs, such as `table.sort`'s comparator or a `string.gsub` function. You get an error saying so.
- In a Lua callback that JavaScript calls synchronously, such as an `Array.prototype.map` function. JavaScript gets a promise instead of the result.
- In a `<close>` variable's `__close`, when an error is what ended the handler. The variable is still closed. If its cleanup needs to wait, catch the error with `pcall` so the handler doesn't end that way.

For the first, wait before or after instead:

```lua
-- fails: the comparator runs inside table.sort, so it can't wait on KV
table.sort(keys, function(a, b) return env.SCORES:get(a) < env.SCORES:get(b) end)

-- works: wait first, then sort
local scores = {}
for _, key in ipairs(keys) do
	scores[key] = env.SCORES:get(key)
end
table.sort(keys, function(a, b) return scores[a] < scores[b] end)
```

## JavaScript libraries

Lua can [require an npm package](js-values.md#npm-packages), but some JavaScript APIs have no Lua spelling:

- A tagged template, such as the `sql` tag of postgres.js. Use the function form a library offers instead, which for postgres.js is `sql.unsafe(query, params)`.
- A callback the library calls synchronously can't wait on a promise, as [above](#waiting-on-promises).
- Lua can't require a JavaScript file of your own, only a package.

Packages are checked less than the rest: the tests here run an ES module and a CommonJS package that requires a Node module. The `pg` driver loads and opens a socket, but nothing here runs it against a database, or runs Browser Rendering's Puppeteer at all.

## Cancelled requests

A handler that is waiting on a promise when its request is cancelled never continues. That happens when the client disconnects, or when the runtime finds the request hung. Nothing tells you at the time.

The handler's Lua thread is ended, and its `<close>` variables closed, once JavaScript's garbage collector finds that nothing can settle the promise. That may be several requests later. A `__close` run then can't wait on a promise or start I/O, as no request is running.

Two cases keep the thread for the isolate's life instead:

- a promise you hold in a variable and pass to `js.await` yourself, rather than a call that waits
- a Worker before compatibility date 2025-05-05, which has no `FinalizationRegistry`

## Memory

- Each Lua function handed to JavaScript is kept until the JavaScript function is garbage collected. Before compatibility date 2025-05-05 (without the `enable_weak_ref` flag), Workers have no `FinalizationRegistry`, so those functions are kept for the isolate's life.
- JavaScript objects that Lua held are released when Lua's garbage collector finds them unused, not when the request ends. If memory matters before then, call `collectgarbage()` after dropping something large, such as a request body.

## Call depth and crashes

- Calls between Lua and JavaScript can nest 100 deep (Lua calling JavaScript that calls Lua, and so on), as each uses the stacks wasm and JavaScript share. Deeper calls raise an error, and so do C functions nested too deeply across all of them (a `string.gsub` callback that calls `string.gsub`, and so on).
- A Lua error or a stack overflow fails only its own request.
- A crash in the wasm itself, which shouldn't happen, starts a new Lua VM for the next request, and module state is lost. Calls still waiting in the old one fail. A Durable Object's Lua instance is made again by its constructor, as after an eviction: what it kept in storage is still there, and what it kept in fields is not.

## Security

- **Lua is not a sandbox here.** Lua code has `js.global`, the Worker's whole JavaScript environment, and with it the bindings, `fetch` and everything else your Worker can reach. Don't `load` or `require` code you don't trust, whether it comes from a request or from storage. Don't `load` bytecode you didn't compile either: Lua doesn't verify it.
- **Building a project runs its code.** The build runs your main module's top level in Node, on your machine or in CI, to list what it exports. `workers-lua test` and the Vitest plugin build too. That code runs with Node's globals rather than a Worker's, the same as a package's install scripts.

## Speed

Only numeric functions compile to full speed (see [How it works](how-it-works.md#compiling-ahead-of-time)). Code that works on tables and strings compiles to run its common cases on the same Lua stack and tables as the interpreter.

So code that works on tables, strings or closures is a few times slower than compiled Rust, C or JavaScript.
