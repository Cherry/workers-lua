# hono

A [Hono](https://hono.dev) app written in Lua, with Hono loaded from npm. To add Lua routes to a Hono app written in TypeScript, see [hono-mount](../hono-mount).

It shows:

- `require('npm:hono')`, and `js.new(Hono)` for `new Hono()`
- Lua functions as Hono handlers, with route parameters, text and JSON
- middleware, where `next()` waits for the route without an `await`
- creating the app in the first request, as npm packages don't exist while the build loads `src/main.lua`

```sh
npm install
npx wrangler dev
curl -i localhost:8787/users/42
```

Tests: [test/examples/hono.test.ts](../../test/examples/hono.test.ts).
