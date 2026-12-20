# Errors

An error raised in Lua that nothing catches fails the request as a `LuaError`. Its stack lists the Lua frames in V8's format, so `wrangler dev` and other tools that read JavaScript stacks show them:

```
LuaError: src/main.lua:8: attempt to index a nil value (field 'missing')
    at explode (src/main.lua:8)
    at helper (src/main.lua:13)
    at <anonymous> (src/main.lua:19)
```

A JavaScript error that passes through Lua, such as one a binding throws, keeps its own frames, and the Lua frames it passed through take the place of the wasm frames that ran them. A frame is named as the calling code named the function, or by the module that holds it (`main.fetch`, `worker.chunks`). A tail call (`return f()`) leaves no frame, as in any Lua traceback.

## Standard library

All of Lua's standard library is available. There is no file system or process: `io.open` and `os.execute` fail as unavailable, `os.exit` raises an error, and `print` writes to the Worker's logs.
