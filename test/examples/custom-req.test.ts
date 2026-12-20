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
let received: { url: string; method: string; headers: Headers; body: string; } | undefined;

async function origin(request: Request): Promise<Response> {
	received = { url: request.url, method: request.method, headers: request.headers, body: await request.text() };
	return new Response('from the origin', { status: 201, headers: { 'server': 'origin/1.0', 'x-origin': 'yes' } });
}

beforeAll(async () => {
	mf = await startExample('custom-req', { outboundService: origin });
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the custom-req example', () => {
	it('answers with a plain string', async () => {
		const response = await mf.dispatchFetch('http://localhost/');
		expect(response.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
		expect(await response.text()).toBe('Hello, World!');
	});

	it('reads every part of a request, turning a returned table into JSON', async () => {
		const response = await mf.dispatchFetch('http://localhost/inspect?q=lua&page=2', {
			method: 'PUT',
			headers: { 'X-Custom': 'value', 'content-type': 'text/plain' },
			body: 'héllo',
		});
		expect(response.headers.get('content-type')).toBe('application/json');
		const body = await json<{ headers: Record<string, string>; }>(response);
		expect(body).toMatchObject({ method: 'PUT', path: '/inspect', query: { q: 'lua', page: '2' }, body: 'héllo' });
		expect(body.headers['x-custom']).toBe('value');
	});

	it('reports a request without a body as null, and no query as an empty object', async () => {
		const response = await mf.dispatchFetch('http://localhost/inspect');
		const body = await json<{ query: Record<string, string>; }>(response);
		expect(body).toMatchObject({ method: 'GET', body: null });
		// toMatchObject would take a query holding the URL itself as matching {}
		expect(body.query).toEqual({});
	});

	it('forwards a modified copy of a request and returns a modified copy of the response', async () => {
		const response = await mf.dispatchFetch('http://localhost/forward/api/items?sort=name', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'cookie': 'session=secret' },
			body: '{"name":"lua"}',
		});
		expect(response.status).toBe(201);
		expect(await response.text()).toBe('from the origin');
		expect(response.headers.get('x-proxied')).toBe('true');
		expect(response.headers.get('x-origin')).toBe('yes');
		expect(response.headers.has('server')).toBe(false);

		expect(received).toMatchObject({ url: 'https://origin.example.com/api/items?sort=name', method: 'POST', body: '{"name":"lua"}' });
		expect(received?.headers.get('content-type')).toBe('application/json');
		expect(received?.headers.get('x-forwarded-host')).toBe('localhost');
		expect(received?.headers.has('cookie')).toBe(false);
	});

	it('refuses to forward to another origin named in the path', async () => {
		for (const path of ['/forward/https://evil.example.com/login', '/forward/%2F%2Fevil.example.com/login']) {
			received = undefined;
			const response = await mf.dispatchFetch(`http://localhost${path}`, { headers: { authorization: 'Bearer secret' } });
			expect(response.status, path).toBe(400);
			expect(received, path).toBeUndefined();
			await response.arrayBuffer();
		}
	});

	it('reads a cloned body twice', async () => {
		const response = await mf.dispatchFetch('http://localhost/clone', { method: 'POST', body: 'naïve café' });
		expect(await response.json()).toEqual({ characters: 10, bytes: 12 });
	});

	it('sets a status text and repeated set-cookie headers', async () => {
		const response = await mf.dispatchFetch('http://localhost/teapot');
		expect(response.status).toBe(418);
		expect(response.statusText).toBe('I\'m a teapot');
		expect(response.headers.getSetCookie()).toEqual(['flavour=earl%20grey; Path=/', 'sugar=2; Path=/']);
		await response.arrayBuffer();
	});

	it('redirects within the site and refuses other origins', async () => {
		const response = await mf.dispatchFetch('http://localhost/go?to=/docs?page=1', { redirect: 'manual' });
		expect(response.status).toBe(302);
		expect(response.headers.get('location')).toBe('http://localhost/docs?page=1');
		await response.arrayBuffer();

		const offsite = await mf.dispatchFetch('http://localhost/go?to=https://evil.example.com/', { redirect: 'manual' });
		expect(offsite.status).toBe(400);
		await offsite.arrayBuffer();
	});
});
