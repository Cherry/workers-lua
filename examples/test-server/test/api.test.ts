// Runs the Worker's Build Output in workerd from Node, with @cloudflare/test-server (createTestServer). The server
// reads .cloudflare/output, which npm test writes first with workers-lua build and cf build: it builds nothing itself.
import { createTestServer } from '@cloudflare/test-server';
import { bindings } from 'cf/config';
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

const server = createTestServer({ workers: [{ projectDir: './' }] });

async function count(name: string, method = 'GET'): Promise<number> {
	const response = await server.fetch(`/counters/${name}`, { method });
	const body = await response.json() as { count: number; };
	return body.count;
}

// longer than the default 10 seconds, which starting workerd for the first time can pass
beforeAll(async () => {
	await server.listen();
}, 60000);

afterEach(async () => {
	// the options the server started with, and fresh storage, so every counter starts at 0
	await server.reset();
});

afterAll(async () => {
	await server.close();
});

describe('the Worker', () => {
	it('answers from the Lua router', async () => {
		const response = await server.fetch('/');
		expect(await response.text()).toBe('Hello from Lua');
	});

	it('keeps each counter in its own Durable Object', async () => {
		expect(await count('visits', 'POST')).toBe(1);
		expect(await count('visits', 'POST')).toBe(2);
		expect(await count('signups', 'POST')).toBe(1);
		expect(await count('visits')).toBe(2);
	});

	it('starts each test with empty storage', async () => {
		expect(await count('visits')).toBe(0);
	});

	it('takes test-only values for vars and secrets', async () => {
		await server.update({ workers: [{ projectDir: './', envOverrides: { GREETING: bindings.text('Hello from a test') } }] });
		const response = await server.fetch('/');
		expect(await response.text()).toBe('Hello from a test');
	});

	it('answers 500 when the handler raises an error', async () => {
		const response = await server.fetch('/boom');
		expect(response.status).toBe(500);
	});
});

describe('the Worker\'s handle', () => {
	it('runs the scheduled handler', async () => {
		await server.getWorker().scheduled({ cron: '0 * * * *' });
		expect(await count(encodeURIComponent('0 * * * *'))).toBe(1);
	});

	it('calls the default export\'s RPC methods', async () => {
		await count('visits', 'POST');
		await count('signups', 'POST');
		const worker = await server.getWorker().getExport<{ total(...names: string[]): Promise<number>; }>();
		expect(await worker.total('visits', 'signups', 'nobody')).toBe(2);
	});

	it('reads and seeds a Durable Object\'s storage, and evicts the object', async () => {
		const worker = server.getWorker();
		await count('visits', 'POST');
		const storage = await worker.getDurableObjectStorage('Counter', { name: 'visits' });
		expect(await storage.exec('SELECT count FROM counts')).toEqual([{ count: 1 }]);

		await storage.exec('UPDATE counts SET count = 41');
		// the Lua object is made again, and reads what storage kept
		await worker.evictDurableObject('Counter', { name: 'visits' });
		expect(await count('visits', 'POST')).toBe(42);
	});
});
