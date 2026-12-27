import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('hono');
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the hono example', () => {
	it('answers Hono routes with Lua functions', async () => {
		const home = await mf.dispatchFetch('http://localhost/');
		expect(await home.text()).toBe('This is Hono, in Lua');
		const user = await mf.dispatchFetch('http://localhost/users/42');
		expect(await user.json()).toEqual({ id: '42', name: 'user-42' });
	});

	it('runs Lua middleware around the route, and around Hono\'s own 404', async () => {
		const user = await mf.dispatchFetch('http://localhost/users/42');
		expect(user.headers.get('x-powered-by')).toBe('Lua');
		const missing = await mf.dispatchFetch('http://localhost/missing');
		expect(missing.status).toBe(404);
		expect(missing.headers.get('x-powered-by')).toBe('Lua');
	});
});
