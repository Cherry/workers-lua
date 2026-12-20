# test-server

Named counters, each a Durable Object, in a project that the `cf` CLI builds from a `cloudflare.config.ts`, tested with [`@cloudflare/test-server`](https://developers.cloudflare.com/workers/testing/test-server/).

It shows:

- a `cloudflare.config.ts` whose `entrypoint` is the `build/worker.js` that `workers-lua build` writes
- a Durable Object declared in the config's `exports`, reached through `ctx.exports`
- `createTestServer` running the project's Build Output: requests, test-only vars, the scheduled handler, the default export's RPC methods, and a Durable Object's storage

`cf` has no build command to run for you, so the scripts in [package.json](package.json) run `workers-lua build` and then `cf build`:

```sh
npm install
npm run dev
curl -X POST localhost:8787/counters/visits
curl localhost:8787/counters/visits
```

Tests: `npm test` builds, then runs [test/api.test.ts](test/api.test.ts). The test server reads `.cloudflare/output` and builds nothing itself, so a test run without a build tests the last one.

The other examples use a wrangler config, and [router](../router) tests with wrangler's `createTestHarness`, which runs the build command for you. See [testing](../../docs/testing.md#javascript-tests-with-the-test-server) for how the two compare.
