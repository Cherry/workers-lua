# digest

Web Crypto from Lua, after the workers-rs `digest` example.

It shows:

- hashing a request body with `crypto.DigestStream` as it streams in, so a large upload is never held in memory
- verifying a webhook's HMAC-SHA256 signature with `worker.crypto.hmac`, compared in constant time with `worker.crypto.equal`
- `worker.crypto.randomUUID`, and URL-safe random tokens from `worker.crypto.randomBytes`

```sh
npm install
npx wrangler dev
curl -X POST localhost:8787/digest --data-binary 'Hello, World!'
curl -X POST 'localhost:8787/digest?algorithm=SHA-512' --data-binary @some-large-file
curl localhost:8787/random
```

Tests: [test/examples/digest.test.ts](../../test/examples/digest.test.ts).
