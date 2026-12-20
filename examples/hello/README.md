# hello

A bit of everything in one Worker: a tour of what workers-lua does, in about a hundred lines.

It shows:

- a router with a parameter, and middleware that adds a header to every response
- reading a JSON body, and catching a Lua error with `pcall`
- a Durable Object, called through `fetch()` and by RPC
- a `WorkerEntrypoint`, called over a service binding, and an RPC method on the Worker itself
- a streamed response, cookies, a SHA-256 digest and a WebSocket that echoes

```sh
npm install
npx wrangler dev
curl localhost:8787/hello/Lua
curl localhost:8787/counter/visits
curl localhost:8787/greet/you
curl localhost:8787/stream
```

The other examples each take one of these further.
