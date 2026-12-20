import { setTimeout as sleep } from 'node:timers/promises';

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from 'vitest';

import { json, startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

const pokemon: Record<string, { id: number; height: number; types: string[]; }> = {
	pikachu: { id: 25, height: 4, types: ['electric'] },
	onix: { id: 95, height: 88, types: ['rock', 'ground'] },
};
const sprite = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 255]);

let mf: Miniflare;
let requests: { url: string; method: string; headers: Headers; body: string; }[] = [];

// Stands in for the internet: every fetch() the Worker makes arrives here
async function upstream(request: Request): Promise<Response> {
	requests.push({ url: request.url, method: request.method, headers: request.headers, body: await request.text() });
	// answers out of order, so concurrent requests resume in a different order than they waited
	await sleep(Math.random() * 20);
	const url = new URL(request.url);
	const name = /^\/api\/v2\/pokemon\/([^/]+)$/.exec(url.pathname)?.[1];
	if (url.hostname === 'pokeapi.co' && name) {
		const found = pokemon[name];
		if (!found) {
			return new Response('Not Found', { status: 404 });
		}
		return Response.json({
			id: found.id,
			name,
			height: found.height,
			types: found.types.map((type, index) => {
				return { slot: index + 1, type: { name: type, url: '' } };
			}),
			sprites: { front_default: `https://sprites.example.com/${name}.png` },
		});
	}
	if (url.hostname === 'sprites.example.com') {
		return new Response(sprite, { headers: { 'content-type': 'image/png' } });
	}
	if (url.hostname === 'hooks.example.com') {
		return new Response(null, { status: 202 });
	}
	return new Response('unexpected request', { status: 500 });
}

beforeAll(async () => {
	mf = await startExample('fetcher', { outboundService: upstream });
});

beforeEach(() => {
	requests = [];
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the fetcher example', () => {
	it('fetches JSON from an API and summarises it', async () => {
		const response = await mf.dispatchFetch('http://localhost/pokemon/onix');
		expect(await response.json()).toEqual({
			id: 95,
			name: 'onix',
			height: 88,
			types: ['rock', 'ground'],
			sprite: 'https://sprites.example.com/onix.png',
		});
		expect(requests[0]?.headers.get('accept')).toBe('application/json');
	});

	it('passes an upstream 404 on', async () => {
		const response = await mf.dispatchFetch('http://localhost/pokemon/missingno');
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: 'Could not fetch missingno' });
	});

	it('fetches two resources concurrently', async () => {
		const response = await mf.dispatchFetch('http://localhost/compare/pikachu/onix');
		expect(await response.json()).toEqual({ taller: 'onix', heights: { pikachu: 4, onix: 88 } });
		expect(requests.map(request => new URL(request.url).pathname).toSorted((first, second) => first.localeCompare(second))).toEqual(['/api/v2/pokemon/onix', '/api/v2/pokemon/pikachu']);
	});

	it('streams a binary body through unchanged, with a header added', async () => {
		const response = await mf.dispatchFetch('http://localhost/sprite/pikachu');
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('image/png');
		expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(sprite);
	});

	it('keeps concurrent requests apart while each waits on its own fetch', async () => {
		const names = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 'pikachu' : 'onix'));
		const responses = await Promise.all(names.map(name => mf.dispatchFetch(`http://localhost/pokemon/${name}`)));
		const bodies = await Promise.all(responses.map(response => json<{ name: string; id: number; }>(response)));
		expect(bodies.map(body => body.name)).toEqual(names);
		expect(bodies.map(body => body.id)).toEqual(names.map(name => pokemon[name]?.id));
	});

	it('posts JSON with headers to a webhook', async () => {
		const response = await mf.dispatchFetch('http://localhost/notify', { method: 'POST', body: JSON.stringify({ type: 'deploy' }) });
		expect(await response.json()).toEqual({ delivered: true, status: 202 });
		const [sent] = requests;
		expect(sent?.method).toBe('POST');
		expect(sent?.url).toBe('https://hooks.example.com/lua');
		expect(sent?.headers.get('content-type')).toBe('application/json');
		expect(sent?.headers.get('x-source')).toBe('workers-lua');
		const body = JSON.parse(sent?.body ?? '') as { event: string; at: number; };
		expect(body.event).toBe('deploy');
		expect(Math.abs(body.at - (Date.now() / 1000))).toBeLessThan(60);
	});
});
