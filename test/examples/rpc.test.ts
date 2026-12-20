// The rpc-client and rpc-server examples together, the client answering requests by calling the server
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { exampleWorker, startWorkers } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startWorkers([await exampleWorker('rpc-client'), await exampleWorker('rpc-server')]);
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the rpc examples', () => {
	it('calls a function of the server\'s default entrypoint', async () => {
		const response = await mf.dispatchFetch('http://localhost/add/1/2');
		expect(await response.json()).toEqual({ sum: 3 });
	});

	it('calls a named entrypoint, which reads its own Worker\'s variables', async () => {
		const response = await mf.dispatchFetch('http://localhost/');
		expect(await response.text()).toBe('Calculator 1.0');
	});

	it('returns numbers across RPC, and the server\'s errors as exceptions', async () => {
		const ok = await mf.dispatchFetch('http://localhost/divide/7/2');
		expect(await ok.json()).toEqual({ quotient: 3.5 });
		const failed = await mf.dispatchFetch('http://localhost/divide/1/0');
		expect(failed.status).toBe(400);
		expect(await failed.json()).toEqual({ error: 'cannot divide by zero' });
	});

	it('passes arrays and objects both ways', async () => {
		const response = await mf.dispatchFetch('http://localhost/stats', { method: 'POST', body: JSON.stringify([3, 1, 4, 1, 5]) });
		expect(await response.json()).toEqual({ count: 5, sum: 14, mean: 2.8, min: 1, max: 5 });
		const empty = await mf.dispatchFetch('http://localhost/stats', { method: 'POST', body: '[]' });
		expect(await empty.json()).toEqual({ count: 0 });
	});

	it('lets the server call back a Lua function the client passed', async () => {
		const response = await mf.dispatchFetch('http://localhost/squares/5');
		expect(await response.json()).toEqual({ squares: [1, 4, 9, 16, 25] });
	});

	it('answers RPC from JavaScript callers too', async () => {
		const server = await mf.getWorker('rpc-server-lua') as unknown as { add(a: number, b: number): Promise<number>; };
		expect(await server.add(20, 22)).toBe(42);
	});
});
