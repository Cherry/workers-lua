# abort-signal

Cancelling `fetch()` with an `AbortSignal`, after the workers-rs `abort-signal` example.

It shows:

- a fetch with a signal that is already aborted, which fails without being sent
- `AbortSignal.timeout`, giving up on an upstream that is too slow, body included
- an `AbortController` that cancels the requests still waiting once the fastest of several mirrors answers, with `js.nowait` and `Promise.any`
- the JavaScript exception a failed fetch raises, read in Lua as `err.name` and `err.message`

```sh
npm install
npx wrangler dev
curl localhost:8787/abort
curl 'localhost:8787/timeout/some/path?ms=500'
curl localhost:8787/mirrors/lua.tar.gz
```

Set `UPSTREAM` and `MIRRORS` in `wrangler.jsonc` to real servers to try it against them.

Tests: [test/examples/abort-signal.test.ts](../../test/examples/abort-signal.test.ts).
