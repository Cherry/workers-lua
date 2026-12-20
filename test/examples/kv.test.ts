import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { json, startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('kv');
});

afterAll(async () => {
	await mf?.dispose();
});

async function put(key: string, body: string, headers: Record<string, string> = {}) {
	const response = await mf.dispatchFetch(`http://localhost/notes/${key}`, { method: 'PUT', body, headers });
	expect(response.status).toBe(204);
	await response.arrayBuffer();
}

describe('the kv example', () => {
	it('stores a note and reads it back with its metadata', async () => {
		await put('hello', 'Hello from KV', { 'x-author': 'ada' });
		const response = await mf.dispatchFetch('http://localhost/notes/hello');
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('Hello from KV');
		expect(response.headers.get('x-author')).toBe('ada');

		// what the Worker wrote is what another client of the namespace sees
		const kv = await mf.getKVNamespace('NOTES');
		const stored = await kv.getWithMetadata('hello');
		expect(stored).toEqual({ value: 'Hello from KV', metadata: { author: 'ada', length: 13 }, cacheStatus: null });
	});

	it('answers 404 for a missing note, and after a delete', async () => {
		const missing = await mf.dispatchFetch('http://localhost/notes/nope');
		expect(missing.status).toBe(404);
		await missing.arrayBuffer();

		await put('temporary', 'soon gone');
		const deleted = await mf.dispatchFetch('http://localhost/notes/temporary', { method: 'DELETE' });
		expect(deleted.status).toBe(204);
		const gone = await mf.dispatchFetch('http://localhost/notes/temporary');
		expect(gone.status).toBe(404);
		await gone.arrayBuffer();
	});

	it('streams a value without changing its bytes', async () => {
		const bytes = new Uint8Array(256).map((_, i) => i);
		const kv = await mf.getKVNamespace('NOTES');
		await kv.put('binary', bytes);
		const response = await mf.dispatchFetch('http://localhost/notes/binary/raw');
		expect(response.headers.get('content-type')).toBe('application/octet-stream');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	});

	it('lists notes by prefix, a page at a time, with their expiration', async () => {
		await put('list-a', 'a', { 'x-author': 'grace' });
		await put('list-b', 'b', { 'x-ttl': '3600' });
		await put('list-c', 'c');

		const first = await mf.dispatchFetch('http://localhost/notes?prefix=list-&limit=2');
		const page = await json<{ keys: { name: string; author: string; expiration?: number; }[]; complete: boolean; cursor: string; }>(first);
		expect(page.keys.map(key => key.name)).toEqual(['list-a', 'list-b']);
		expect(page.keys[0]?.author).toBe('grace');
		const expiration = page.keys[1]?.expiration ?? 0;
		expect(expiration).toBeGreaterThan((Date.now() / 1000) + 3500);
		expect(page.complete).toBe(false);

		const second = await mf.dispatchFetch(`http://localhost/notes?prefix=list-&limit=2&cursor=${encodeURIComponent(page.cursor)}`);
		const rest = await json<{ keys: { name: string; }[]; complete: boolean; }>(second);
		expect(rest.keys.map(key => key.name)).toEqual(['list-c']);
		expect(rest.complete).toBe(true);
	});

	it('lists an empty prefix as an empty array', async () => {
		const response = await mf.dispatchFetch('http://localhost/notes?prefix=nothing-here');
		expect(await response.json()).toEqual({ keys: [], complete: true });
	});

	it('rejects an expiration KV does not allow', async () => {
		const response = await mf.dispatchFetch('http://localhost/notes/short', { method: 'PUT', body: 'x', headers: { 'x-ttl': '5' } });
		expect(response.status).toBe(400);
		expect(await response.text()).toMatch(/expiration_ttl.*60/i);
	});

	it('stores JSON and reads it back parsed, with defaults before anything is stored', async () => {
		const defaults = await mf.dispatchFetch('http://localhost/settings');
		expect(await defaults.json()).toEqual({ theme: 'light', fontSize: 14 });

		const saved = await mf.dispatchFetch('http://localhost/settings', { method: 'PUT', body: JSON.stringify({ theme: 'dark', fontSize: 18 }) });
		expect(saved.status).toBe(204);
		await saved.arrayBuffer();
		const response = await mf.dispatchFetch('http://localhost/settings');
		expect(await response.json()).toEqual({ theme: 'dark', fontSize: 18 });

		const invalid = await mf.dispatchFetch('http://localhost/settings', { method: 'PUT', body: JSON.stringify({ fontSize: 1 }) });
		expect(invalid.status).toBe(422);
		await invalid.arrayBuffer();
	});
});
