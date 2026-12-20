# html-rewriter

A page changed as it streams through the Worker, with [HTMLRewriter](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/).

It shows:

- `js.new(js.global.HTMLRewriter)`, with handlers as Lua tables of functions
- element handlers that read and set attributes, set content, and remove an element
- a handler that waits on KV before it replaces an element, as an edge-side include
- a text handler, which gets a text node in chunks
- document handlers for comments and for the end, written `['end']` as `end` is a Lua keyword

```sh
npm install
npx wrangler kv key put banner '<aside>Lua 5.5 is out</aside>' --binding SNIPPETS --local
npx wrangler dev
curl localhost:8787
```

Tests: [test/examples/html-rewriter.test.ts](../../test/examples/html-rewriter.test.ts).
