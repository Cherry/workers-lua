import { setTimeout as sleep } from 'node:timers/promises';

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
let upstreamCalls = 0;

// /delay/<ms> answers after ms milliseconds; the US mirror is slow and the EU one fast
async function upstream(request: Request): Promise<Response> {
	upstreamCalls++;
	const url = new URL(request.url);
	if (url.hostname === 'us.mirror.example.com') {
		await sleep(1500);
		return new Response(`slow mirror: ${url.pathname}`);
	}
	if (url.hostname === 'eu.mirror.example.com') {
		return new Response(`fast mirror: ${url.pathname}`);
	}
	const delay = /^\/delay\/(\d+)$/.exec(url.pathname)?.[1];
	if (delay) {
		await sleep(Number(delay));
	}
	return new Response(`upstream ${url.pathname}`);
}

beforeAll(async () => {
	mf = await startExample('abort-signal', { outboundService: upstream });
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the abort-signal example', () => {
	it('fails a fetch with an aborted signal without sending it', async () => {
		const before = upstreamCalls;
		const response = await mf.dispatchFetch('http://localhost/abort');
		expect(response.status).toBe(504);
		expect(await response.json()).toEqual({ error: 'AbortError', message: expect.any(String) });
		expect(upstreamCalls).toBe(before);
	});

	it('answers when the upstream beats the timeout', async () => {
		const response = await mf.dispatchFetch('http://localhost/timeout/delay/10?ms=2000');
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('Got response: upstream /delay/10');
	});

	it('gives up on an upstream slower than the timeout', async () => {
		const started = Date.now();
		const response = await mf.dispatchFetch('http://localhost/timeout/delay/3000?ms=100');
		expect(response.status).toBe(504);
		expect(await response.json()).toEqual({ error: 'TimeoutError', message: expect.any(String) });
		expect(Date.now() - started).toBeLessThan(2000);
	});

	it('answers with the fastest mirror without waiting for the others', async () => {
		const started = Date.now();
		const response = await mf.dispatchFetch('http://localhost/mirrors/files/lua.tar.gz');
		expect(await response.text()).toBe('fast mirror: /files/lua.tar.gz');
		expect(response.headers.get('x-mirror')).toBe('eu.mirror.example.com');
		expect(Date.now() - started).toBeLessThan(1200);
	});
});
