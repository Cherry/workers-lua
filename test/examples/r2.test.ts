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
	mf = await startExample('r2');
});

afterAll(async () => {
	await mf?.dispose();
});

async function upload(key: string, body: string | Uint8Array, headers: Record<string, string> = {}) {
	const response = await mf.dispatchFetch(`http://localhost/files/${key}`, { method: 'PUT', body, headers });
	expect(response.status).toBe(201);
	return json<{ key: string; size: number; etag: string; }>(response);
}

describe('the r2 example', () => {
	it('uploads a file and downloads it with its content type', async () => {
		const uploaded = await upload('docs/readme.txt', 'Hello from R2', { 'content-type': 'text/plain', 'x-uploaded-by': 'ada' });
		expect(uploaded).toEqual({ key: 'docs/readme.txt', size: 13, etag: expect.any(String) });

		const response = await mf.dispatchFetch('http://localhost/files/docs/readme.txt');
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain');
		expect(response.headers.get('etag')).toBe(`"${uploaded.etag}"`);
		expect(await response.text()).toBe('Hello from R2');

		const bucket = await mf.getR2Bucket('BUCKET');
		const object = await bucket.head('docs/readme.txt');
		expect(object?.customMetadata).toEqual({ uploadedBy: 'ada' });
	});

	it('keeps binary uploads byte for byte', async () => {
		const bytes = new Uint8Array(1024).map((_, i) => (i * 7) % 256);
		await upload('bin/data', bytes, { 'content-type': 'application/octet-stream' });
		const response = await mf.dispatchFetch('http://localhost/files/bin/data');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	});

	it('serves byte ranges', async () => {
		await upload('digits', '0123456789');
		const response = await mf.dispatchFetch('http://localhost/files/digits', { headers: { range: 'bytes=2-5' } });
		expect(response.status).toBe(206);
		expect(response.headers.get('content-range')).toBe('bytes 2-5/10');
		expect(await response.text()).toBe('2345');
	});

	it('answers 304 when the client already has the current version', async () => {
		const { etag } = await upload('cached.txt', 'cache me');
		const response = await mf.dispatchFetch('http://localhost/files/cached.txt', { headers: { 'if-none-match': `"${etag}"` } });
		expect(response.status).toBe(304);
		await response.arrayBuffer();

		const changed = await mf.dispatchFetch('http://localhost/files/cached.txt', { headers: { 'if-none-match': '"stale"' } });
		expect(changed.status).toBe(200);
		expect(await changed.text()).toBe('cache me');
	});

	it('lists files by prefix with their metadata', async () => {
		await upload('photos/a.jpg', 'a', { 'content-type': 'image/jpeg', 'x-uploaded-by': 'grace' });
		await upload('photos/b.png', 'bb', { 'content-type': 'image/png' });
		const response = await mf.dispatchFetch('http://localhost/files?prefix=photos/');
		expect(await response.json()).toEqual({
			files: [
				{ key: 'photos/a.jpg', size: 1, contentType: 'image/jpeg', uploadedBy: 'grace' },
				{ key: 'photos/b.png', size: 2, contentType: 'image/png', uploadedBy: 'anonymous' },
			],
			truncated: false,
		});

		const empty = await mf.dispatchFetch('http://localhost/files?prefix=nothing/');
		expect(await empty.json()).toEqual({ files: [], truncated: false });
	});

	it('deletes files and answers 404 for missing ones', async () => {
		await upload('trash.txt', 'bye');
		const deleted = await mf.dispatchFetch('http://localhost/files/trash.txt', { method: 'DELETE' });
		expect(deleted.status).toBe(204);
		const missing = await mf.dispatchFetch('http://localhost/files/trash.txt');
		expect(missing.status).toBe(404);
		await missing.arrayBuffer();
	});

	it('answers HEAD requests with the headers and no body', async () => {
		await upload('head.txt', 'only headers', { 'content-type': 'text/plain' });
		const response = await mf.dispatchFetch('http://localhost/files/head.txt', { method: 'HEAD' });
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain');
		expect(await response.text()).toBe('');
	});
});
