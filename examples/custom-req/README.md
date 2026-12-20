# custom-req

Working with `Request` and `Response` objects, after the workers-rs `custom-req` example. Where a Rust Worker defines its own request and response types, a Lua Worker can return plain values: a string is a text response, and here a middleware turns returned tables into JSON.

It shows:

- reading a request's method, URL, query, headers (iterated with `pairs`) and body
- copying a request with a new URL and changed headers to forward it, and copying the response to change its headers
- `request:clone()` to read a body twice
- a status text, and repeated `Set-Cookie` headers with `headers:append`
- redirects resolved against the request's URL, refusing other origins

```sh
npm install
npx wrangler dev
curl -X PUT 'localhost:8787/inspect?q=lua' -H 'x-custom: value' -d 'hello'
curl -i localhost:8787/teapot
```

Tests: [test/examples/custom-req.test.ts](../../test/examples/custom-req.test.ts).
