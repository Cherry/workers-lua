import { createHash, createHmac } from 'node:crypto';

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
	mf = await startExample('digest');
});

afterAll(async () => {
	await mf?.dispose();
});

function sign(body: string, secret = 'lua-is-fun') {
	return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('the digest example', () => {
	it('hashes a body with SHA-256 by default', async () => {
		const response = await mf.dispatchFetch('http://localhost/digest', { method: 'POST', body: 'Hello, World!' });
		expect(await response.json()).toEqual({
			algorithm: 'SHA-256',
			hex: 'dffd6021bb2bd5b0af676290809ec3a53191dd81c7f70a4b28688a362182986f',
			base64: createHash('sha256').update('Hello, World!').digest('base64'),
		});
	});

	it('hashes a large streamed body with another algorithm', async () => {
		const chunk = new Uint8Array(64 * 1024).map((_, i) => i % 251);
		const chunks = 32;
		let remaining = chunks;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(chunk);
				remaining--;
				if (remaining === 0) {
					controller.close();
				}
			},
		});
		const response = await mf.dispatchFetch('http://localhost/digest?algorithm=SHA-1', { method: 'POST', body, duplex: 'half' });
		const expected = createHash('sha1');
		for (let i = 0; i < chunks; i++) {
			expected.update(chunk);
		}
		expect(await response.json()).toMatchObject({ algorithm: 'SHA-1', hex: expected.digest('hex') });
	});

	it('hashes an empty body', async () => {
		const response = await mf.dispatchFetch('http://localhost/digest', { method: 'POST' });
		expect(await response.json()).toMatchObject({ hex: createHash('sha256').digest('hex') });
	});

	it('rejects an unknown algorithm', async () => {
		const response = await mf.dispatchFetch('http://localhost/digest?algorithm=ROT13', { method: 'POST', body: 'x' });
		expect(response.status).toBe(400);
		expect(await response.text()).toBe('Unsupported algorithm ROT13');
	});

	it('accepts a webhook with a valid signature', async () => {
		const body = JSON.stringify({ action: 'opened' });
		const response = await mf.dispatchFetch('http://localhost/webhook', { method: 'POST', body, headers: { 'x-signature': sign(body) } });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ received: 'opened' });
	});

	it('rejects a webhook signed with another secret, a tampered body or no signature', async () => {
		const body = JSON.stringify({ action: 'opened' });
		const attempts = [
			{ 'x-signature': sign(body, 'wrong') },
			{ 'x-signature': sign(JSON.stringify({ action: 'closed' })) },
			{},
		];
		for (const headers of attempts) {
			const response = await mf.dispatchFetch('http://localhost/webhook', { method: 'POST', body, headers });
			expect(response.status).toBe(401);
			expect(await response.json()).toEqual({ error: 'Invalid signature' });
		}
	});

	it('makes random UUIDs and URL-safe tokens', async () => {
		const random = async () => {
			const response = await mf.dispatchFetch('http://localhost/random');
			return json<{ uuid: string; token: string; }>(response);
		};
		const first = await random();
		const second = await random();
		expect(first.uuid).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
		expect(first.token).toMatch(/^[\w-]{43}$/);
		expect(Buffer.from(first.token, 'base64url')).toHaveLength(32);
		expect(second.uuid).not.toBe(first.uuid);
		expect(second.token).not.toBe(first.token);
	});
});
