# Errors

A Lua error that nothing catches fails the request with a `LuaError`. Its stack lists the Lua frames in V8's format, so `wrangler dev` and anything else that reads JavaScript stacks shows them:

```
LuaError: src/main.lua:8: attempt to index a nil value (field 'missing')
    at explode (src/main.lua:8)
    at helper (src/main.lua:13)
    at <anonymous> (src/main.lua:19)
```

When reading a stack:

- A frame is named the way the calling code named the function (`explode`), or after the module that holds it (`main.fetch`, `worker.chunks`).
- A tail call (`return f()`) leaves no frame, the same as in any Lua traceback.
- A JavaScript error that passes through Lua, like one a binding throws, keeps its own frames. The Lua frames it passed through replace the wasm frames that ran them.

## Standard library

All of Lua's standard library is available, but a Worker has no file system and no processes:

- `io.open` and `os.execute` fail as unavailable.
- `os.exit` raises an error.
- `print` writes to the Worker's logs.
