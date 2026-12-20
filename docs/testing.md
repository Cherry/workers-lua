# Testing

There are three ways to test a Lua Worker:

- [Lua tests](#lua-tests): `*.test.lua` files, run with `workers-lua test`
- [The Vitest integration](#javascript-tests-with-the-vitest-integration): JavaScript tests that run inside workerd, beside the Worker
- [A test server](#javascript-tests-with-the-test-server): JavaScript tests that run in Node and call the Worker from outside

All three run the Worker in workerd, the runtime that runs Workers, with the bindings from your config.

## Lua tests

`workers-lua test` runs the `*.test.lua` files in `src/` and `test/` inside the Worker. The bindings (KV, D1, R2, Durable Objects and the rest) are local ones, the same as `wrangler dev` makes. It uses the project's own `wrangler` to run them.

```lua
-- test/notes.test.lua
local test = require('worker.test')
local describe, it, expect = test.describe, test.it, test.expect

describe('notes', function()
	test.beforeEach(function()
		test.env.NOTES:put('seeded', 'hello')
	end)

	it('reads a note', function()
		local response = test.fetch('/notes/seeded')
		expect(response.status):toBe(200)
		expect(response:text()):toBe('hello')
	end)
end)
```

```sh
npx workers-lua test          # every test
npx workers-lua test notes    # the tests whose names contain "notes"
```

```
test/notes.test.lua
  ✓ notes > reads a note
  ✗ notes > lists notes
      test/notes.test.lua:18: expected 1 to be 2
        at test/notes.test.lua:18

1 passed, 1 failed, in 1 files
```

A failure names the line of your test that raised it. The command exits with 1 when a test fails, or when there are no tests.

### The test API

- `test.fetch(path or request, init)` calls your fetch handler and returns a Response, even if the handler returned a string. A path such as `/notes/seeded` is requested on `http://localhost`.
- `test.env` and `test.ctx` are the `env` and `ctx` your handlers get.
- `describe` groups tests. `beforeEach` and `afterEach` run around each test in their `describe`, or in their file when they're outside one.
- The matchers are `toBe`, `toEqual`, `toBeNil`, `toBeTruthy`, `toContain`, `toMatch` (a Lua pattern) and `toThrow`. `toEqual` compares tables, JavaScript arrays and plain objects by their contents.
- `never` expects the opposite: `expect('abc').never:toContain('z')`.

### Storage

Every test in a run shares one Worker and its storage. Each run starts with empty storage and with each D1 database's migrations applied, as `wrangler d1 migrations apply --local` would.

Nothing is reset between tests, so give each test its own keys, or clear what it wrote in `afterEach`.

### Builds and types

`workers-lua build` leaves out the test files and `worker.test`, so neither ships in your Worker. `types/worker/test.lua` types `worker.test` for the language server.

[npm packages](js-values.md#npm-packages) that your Worker or its tests require are bundled for the run with wrangler's esbuild, using your wrangler config's `alias` and `define`. That is close to what `wrangler dev` does but not the same code, so a package that behaves differently between the two is worth reporting.

## JavaScript tests with the Vitest integration

The [Workers Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/), `@cloudflare/vitest-plugin`, runs Vitest tests inside workerd, beside your Worker. Add `luaWorker()` from `workers-lua/vitest` before it:

```ts
// vitest.config.ts
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { luaWorker } from 'workers-lua/vitest';

export default defineConfig({
	plugins: [luaWorker(), cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' } })],
});
```

`luaWorker()` builds the Worker when Vitest starts. In watch mode, it rebuilds the Worker and reruns the tests when a Lua source changes.

```ts
// test/notes.test.ts
import { env, exports } from 'cloudflare:workers';
import { expect, it } from 'vitest';

it('reads a note', async () => {
	await env.NOTES.put('seeded', 'hello');
	const response = await exports.default.fetch('http://localhost/notes/seeded');
	expect(await response.text()).toBe('hello');
});
```

`exports.default` is the Lua Worker, and `env` holds its bindings. Storage carries over from one test to the next, so give each test its own keys.

## JavaScript tests with the test server

A test server runs the Worker from Node, so it works with any Node test runner. There are two, and the one to use depends on how the project is built:

- wrangler's `createTestHarness`, for a project with a wrangler config
- the newer `createTestServer`, for a project that `cf` builds

### `createTestHarness`

`createTestHarness` runs the build command in your wrangler config before it starts, so a Lua Worker needs no extra setup:

```ts
// test/api.test.ts
import { createTestHarness } from 'wrangler';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

const server = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
beforeAll(() => server.listen());
afterEach(() => server.reset()); // empty storage and a new isolate for the next test
afterAll(() => server.close());

it('starts with no users', async () => {
	const response = await server.fetch('/users');
	expect(await response.json()).toEqual({ users: [], total: 0 });
});
```

`server.getWorker()` gives you `getEnv()` for the bindings, `getExport()` for RPC methods and `scheduled()` for Cron Triggers. It also has helpers for D1 migrations, Durable Objects and Workflows.

Run the tests from the project's folder, because wrangler runs the build command in the current directory.

### `@cloudflare/test-server`

`createTestServer`, from [`@cloudflare/test-server`](https://developers.cloudflare.com/workers/testing/test-server/), is the test server for projects that the `cf` CLI builds from a `cloudflare.config.ts`. `createTestHarness` reads wrangler configs only, so [move to this one](https://developers.cloudflare.com/workers/testing/test-server/migrate-from-create-test-harness/) when you move the project to `cf`. Cloudflare calls the package experimental, and its API may change in minor versions.

It runs the project's Build Output, `.cloudflare/output`, and builds nothing itself. `cf` has no build command to run either. So there are two things to set up.

First, point the config's `entrypoint` at the file `workers-lua build` writes:

```ts
// cloudflare.config.ts
import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig({
	worker: {
		name: 'my-worker',
		compatibilityDate: '2026-12-01',
		entrypoint: './build/worker.js',
		env: { GREETING: bindings.text('Hello') },
		exports: { Counter: exports.durableObject({ storage: 'sqlite' }) },
	},
});
```

Second, run both builds before the tests:

```json
"scripts": {
	"build": "workers-lua build && cf build",
	"test": "node --run build && vitest run"
}
```

The tests themselves look much the same:

```ts
// test/api.test.ts
import { createTestServer } from '@cloudflare/test-server';
import { bindings } from 'cf/config';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

const server = createTestServer({ workers: [{ projectDir: './' }] });
beforeAll(() => server.listen());
afterEach(() => server.reset());
afterAll(() => server.close());

it('takes a test-only greeting', async () => {
	await server.update({ workers: [{ projectDir: './', envOverrides: { GREETING: bindings.text('Hi') } }] });
	const response = await server.fetch('/');
	expect(await response.text()).toBe('Hi');
});
```

What differs from `createTestHarness` for a Lua Worker:

- Tests run against the last build, whenever that was, so keep the build in the `test` script (or add `luaWorker()` from `workers-lua/vite` if Vite builds the project).
- `cf build` delegates to Vite (when `@cloudflare/vite-plugin` is installed) or the project's own `wrangler`.
- An error the handler raises reaches the test as a 500 response, not as a rejected `fetch`.
- The Durable Object and Workflow helpers take the name the main module exports the class under, such as `getDurableObjectStorage('Counter', { name: 'visits' })`.
- A class in the config's `exports` needs no binding. Lua reaches it through `ctx.exports.Counter`, which `build/types/env.lua` types for LuaLS.
- `workers-lua test` and `workers-lua types` also read `cloudflare.config.ts` directly (with `--mode <name>` if needed), so Lua tests and generated `Env`/`Exports` types work in `cf` projects too.

With a cf config, `workers-lua test --mode staging` uses `.dev.vars.staging` in place of `.dev.vars` when present. If neither exists, it merges `.env`, `.env.local`, `.env.staging`, and `.env.staging.local` in that order. Later files override earlier values.

For one D1 binding, the cf test runner applies SQL files from `migrations/` beside the config. If multiple databases need migrations, use a Wrangler config with a separate `migrations_dir` for each binding.

## Examples

Each of these runs its tests with `npm test`:

| Example | Tests |
| --- | --- |
| [examples/kv](../examples/kv) | Lua tests and Vitest integration tests |
| [examples/d1](../examples/d1) | Lua tests |
| [examples/router](../examples/router) | Lua tests and `createTestHarness` tests |
| [examples/test-server](../examples/test-server) | `createTestServer` tests, in a `cf` project |
