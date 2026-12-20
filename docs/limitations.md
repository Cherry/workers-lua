# Limitations

- Lua can't wait on a promise inside a callback Lua's C library runs, such as `table.sort`'s comparator or a `string.gsub` function. You get an error saying so; wait before or after instead.
- Each Lua function handed to JavaScript is kept until the JavaScript function is garbage collected. Before compatibility date 2025-05-05 (without the `enable_weak_ref` flag) Workers have no `FinalizationRegistry`, so they're kept for the isolate's life.
- Calls between Lua and JavaScript can nest 100 deep (Lua calling JavaScript that calls Lua, and so on), as each uses the stacks wasm and JavaScript share. Deeper calls raise an error.
- A Lua callback that JavaScript calls synchronously, such as an `Array.prototype.map` function, can't wait on a promise: JavaScript gets a promise instead of its result.
- A Lua error or a stack overflow fails only its request. A crash in the wasm itself (which shouldn't happen) starts a new Lua VM for the next request, losing module state.
- Only numeric functions compile to full speed (see [How it works](how-it-works.md)). Loops over tables and strings compile to run their common cases, and everything else is interpreted, so code working on tables, strings or closures is a few times slower than compiled Rust, C or JavaScript.
