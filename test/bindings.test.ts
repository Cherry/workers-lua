// Bindings with no example of their own, run from Lua against Miniflare's local version of each.
import path from 'node:path';

import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { json, startWorkers, workerIn } from './examples/helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startWorkers([await workerIn(path.join(import.meta.dirname, 'fixtures', 'bindings'))]);
});

afterAll(async () => {
	await mf?.dispose();
});

async function allowed(key: string): Promise<boolean> {
	const response = await mf.dispatchFetch(`http://localhost/limit/${key}`);
	const { success } = await json<{ success: boolean; }>(response);
	return success;
}

describe('bindings', () => {
	it('counts a rate limit by key', async () => {
		expect([await allowed('ada'), await allowed('ada'), await allowed('ada')]).toEqual([true, true, false]);
		expect(await allowed('grace')).toBe(true);
	});

	it('writes an Analytics Engine data point', async () => {
		const response = await mf.dispatchFetch('http://localhost/events', { method: 'POST' });
		expect(response.status).toBe(204);
	});

	it('reads a Secrets Store secret', async () => {
		const secrets = await mf.getSecretsStoreSecretAPI('TOKEN');
		await secrets().create('s3cret');
		const response = await mf.dispatchFetch('http://localhost/secret');
		expect(await response.text()).toBe('s3cret');
	});

	it('reads the version metadata', async () => {
		const response = await mf.dispatchFetch('http://localhost/version');
		const version = await json<Record<string, unknown>>(response);
		expect(version).toEqual({ id: expect.any(String), tag: expect.any(String), timestamp: expect.any(String) });
	});

	it('creates, links and updates custom tracing spans across yields', async () => {
		const response = await mf.dispatchFetch('http://localhost/trace');
		expect(await json<Record<string, unknown>>(response)).toEqual({
			hasContext: true,
			activeAfterYield: true,
			withMatches: true,
			result: 'done',
			entered: 'entered-ok',
		});
	});
});
