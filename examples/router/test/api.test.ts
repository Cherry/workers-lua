// Runs the built Worker in workerd from Node, with wrangler's test server (createTestHarness), which runs the build
// command in wrangler.jsonc first. Run vitest from this folder, as the build command runs in the current directory.
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';
import { createTestHarness } from 'wrangler';

const server = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });

// longer than the default 10 seconds, which building and starting workerd for the first time can pass
beforeAll(async () => {
	await server.listen();
}, 60000);

afterEach(async () => {
	// fresh storage and a fresh isolate for each test, so the users the Worker keeps in memory start empty
	await server.reset();
});

afterAll(async () => {
	await server.close();
});

describe('the router', () => {
	it('creates and lists users', async () => {
		const created = await server.fetch('/users', { method: 'POST', body: JSON.stringify({ name: 'Ada' }) });
		expect(created.status).toBe(201);

		const list = await server.fetch('/users');
		expect(await list.json()).toEqual({ users: [{ id: 1, name: 'Ada' }], total: 1 });
	});

	it('starts each test empty', async () => {
		const list = await server.fetch('/users');
		expect(await list.json()).toEqual({ users: [], total: 0 });
	});

	it('takes test-only vars', async () => {
		await server.update({ workers: [{ configPath: './wrangler.jsonc', vars: { ADMIN_TOKEN: 'test-token' } }] });
		const response = await server.fetch('/admin/stats', { headers: { authorization: 'Bearer test-token' } });
		expect(response.status).toBe(200);
	});
});
