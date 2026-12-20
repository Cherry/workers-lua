# kv

Notes stored in [Workers KV](https://developers.cloudflare.com/kv/).

It shows:

- `put` with metadata and an expiration TTL, and `getWithMetadata`
- `list` with a prefix, a limit and a cursor for the next page
- `delete`
- the `json` and `stream` read types: a JSON value read as a table, and a value streamed to the client without passing through Lua
- a rejected promise caught with `pcall`

```sh
npm install
npx wrangler dev
curl -X PUT localhost:8787/notes/hello -H 'x-author: ada' -d 'Hello from KV'
curl localhost:8787/notes/hello
curl 'localhost:8787/notes?prefix=he'
```

`wrangler deploy` creates the namespace the first time, since `wrangler.jsonc` gives it no id.

Tests: `npm test` runs [test/notes.test.lua](test/notes.test.lua) with `workers-lua test`, and [test/notes.test.ts](test/notes.test.ts) with the [Workers Vitest integration](../../docs/testing.md#javascript-tests-with-the-vitest-integration). [test/examples/kv.test.ts](../../test/examples/kv.test.ts) tests more.
