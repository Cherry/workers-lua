import fs from 'node:fs';
import path from 'node:path';

import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { exampleDir, json, startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;
const publicDir = path.join(exampleDir('static-assets'), 'public');
const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');

beforeAll(async () => {
	mf = await startExample('static-assets');
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the static-assets example', () => {
	it('serves index.html at the root', async () => {
		const response = await mf.dispatchFetch('http://localhost/');
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toMatch(/^text\/html/);
		expect(await response.text()).toBe(indexHtml);
	});

	it('serves files with their content type and the headers from _headers', async () => {
		const response = await mf.dispatchFetch('http://localhost/styles.css');
		expect(response.headers.get('content-type')).toMatch(/^text\/css/);
		expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
		expect(await response.text()).toBe(fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8'));
	});

	it('answers API routes from Lua, reading an asset through the binding', async () => {
		const response = await mf.dispatchFetch('http://localhost/api/products');
		const { products } = await json<{ products: { name: string; }[]; }>(response);
		expect(products.map(product => product.name)).toEqual(['Moon lamp', 'Coroutine mug', 'Metatable poster']);

		const filtered = await mf.dispatchFetch('http://localhost/api/products?q=MUG');
		expect(await filtered.json()).toEqual({ products: [{ id: 2, name: 'Coroutine mug', price: 1200 }] });

		const none = await mf.dispatchFetch('http://localhost/api/products?q=nothing');
		expect(await none.json()).toEqual({ products: [] });
	});

	it('finds a product by id, or answers a JSON 404', async () => {
		const found = await mf.dispatchFetch('http://localhost/api/products/3');
		expect(await found.json()).toEqual({ id: 3, name: 'Metatable poster', price: 900 });
		const missing = await mf.dispatchFetch('http://localhost/api/products/99');
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ error: 'No such product' });
	});

	it('runs the Worker first for /api/, even where a file would match', async () => {
		const response = await mf.dispatchFetch('http://localhost/api/unknown');
		expect(response.status).toBe(404);
		expect(response.headers.get('content-type')).toBe('application/json');
		expect(await response.json()).toEqual({ error: 'No API route /api/unknown' });
	});

	it('serves index.html for client-side routes', async () => {
		const response = await mf.dispatchFetch('http://localhost/products/moon-lamp', { headers: { 'sec-fetch-mode': 'navigate', 'accept': 'text/html' } });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(indexHtml);
	});

	it('serves the data files themselves', async () => {
		const response = await mf.dispatchFetch('http://localhost/data/products.json');
		expect(response.headers.get('content-type')).toMatch(/^application\/json/);
		expect(await response.json()).toHaveLength(3);
	});
});
