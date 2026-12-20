# Testing

There are three ways to test a Lua Worker. Each runs it in workerd, the runtime that runs Workers, with the bindings of your wrangler config.

## Lua tests

`workers-lua test` runs the `*.test.lua` files in `src/` and `test/` inside the Worker, with local KV, D1, R2, Durable Objects and the other bindings, as `wrangler dev` makes them. It runs them with the project's `wrangler`.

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

- `test.fetch(path or request, init)` calls your fetch handler. A path is on `http://localhost`, and a string the handler returns becomes a Response. `test.env` and `test.ctx` are what handlers get.
- The matchers are `toBe`, `toEqual`, `toBeNil`, `toBeTruthy`, `toContain`, `toMatch` (a Lua pattern) and `toThrow`. `toEqual` compares tables, JavaScript arrays and plain objects by their contents. `expect(x).never` expects the opposite.
- `describe` groups tests. `beforeEach` and `afterEach` run around each test in their `describe`, or in their file.
- A failure names the line of your test that raised it. The command exits with 1 when a test fails, or when there are none.
- The tests share one Worker, and its storage, for the run. Each run starts with empty storage, with the migrations of each D1 database applied, as `wrangler d1 migrations apply --local` would. Within a run, give each test its own keys, or clear what it wrote in `afterEach`.

`workers-lua build` leaves out the test files and `worker.test`. `types/worker/test.lua` types `worker.test` for the language server.

## JavaScript tests with the Vitest integration

The [Workers Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/), `@cloudflare/vitest-plugin`, runs vitest tests inside workerd, beside your Worker. Add `workers-lua/vitest` before it. It builds the Worker when vitest starts. In watch mode, it rebuilds the Worker and reruns the tests when a Lua source changes:

```ts
// vitest.config.ts
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { luaWorker } from 'workers-lua/vitest';

export default defineConfig({
	plugins: [luaWorker(), cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' } })],
});
```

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

Wrangler's [test server](https://developers.cloudflare.com/workers/testing/test-server/), `createTestHarness`, runs the Worker from Node, for any Node test runner. It runs the build command in your wrangler config first, so a Lua Worker needs nothing more:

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

`server.getWorker()` gives `getEnv()` for the bindings, `getExport()` for RPC methods and `scheduled()` for Cron Triggers. It also has helpers for D1 migrations, Durable Objects and Workflows. Run the tests from the project's folder, because wrangler runs the build command in the current directory.

[examples/kv](../examples/kv) has Lua tests and Vitest integration tests, and [examples/d1](../examples/d1) has Lua tests. [examples/router](../examples/router) has Lua tests and test server tests. Both run their tests with `npm test`, which runs `workers-lua test && vitest run`.
