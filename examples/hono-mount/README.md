# hono-mount

A [Hono](https://hono.dev) app in TypeScript with some of its routes in Lua. To write the whole app in Lua, see [hono](../hono).

It shows:

- `main` in the wrangler config set to `src/index.ts`, which imports the `build/worker.js` that workers-lua builds
- Hono's `mount()`, which passes everything under `/lua` to the Lua router with `/lua` taken off the path
- types for the import, from the `build/worker.d.ts` written beside it

```sh
npm install
npx wrangler dev
curl localhost:8787
curl localhost:8787/lua/users/42
```

Tests: [test/examples/hono-mount.test.ts](../../test/examples/hono-mount.test.ts).
