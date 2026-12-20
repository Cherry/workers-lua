# router

A small JSON API built with `worker.router`, the Lua counterpart of the workers-rs `router` and `axum` examples.

It shows:

- routes with parameters (`/users/:id`) and a wildcard (`/files/*`)
- query strings (`/users?limit=2&offset=1`)
- reading JSON bodies, and answering 400 or 422 when they're wrong
- middleware: one that turns errors into a JSON 500, and one with a prefix, `router:use('/admin', ...)`, that guards `/admin` and everything under it with a bearer token
- the router's automatic 405 for a known path with another method, and a custom 404

```sh
npm install
npx wrangler dev
curl -X POST localhost:8787/users -d '{"name":"Ada"}'
curl localhost:8787/users
curl localhost:8787/admin/stats -H 'authorization: Bearer let-me-in'
```

Tests: `npm test` runs [test/router.test.lua](test/router.test.lua) with `workers-lua test`, and [test/api.test.ts](test/api.test.ts) with [wrangler's test server](../../docs/testing.md#javascript-tests-with-the-test-server). [test/examples/router.test.ts](../../test/examples/router.test.ts) tests more.
