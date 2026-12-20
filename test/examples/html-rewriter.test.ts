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
	mf = await startExample('html-rewriter');
});

afterAll(async () => {
	await mf?.dispose();
});

async function page(): Promise<string> {
	const response = await mf.dispatchFetch('http://localhost/');
	expect(response.headers.get('content-type')).toBe('text/html;charset=UTF-8');
	return response.text();
}

describe('the html-rewriter example', () => {
	it('rewrites elements by selector, reading and setting their attributes and content', async () => {
		const html = await page();
		expect(html).toContain('<title>Lua on Workers</title>');
		expect(html).toContain('<a href="/docs">docs</a>');
		expect(html).toContain('<a href="https://www.lua.org/manual/5.5/" target="_blank" rel="noopener">Lua manual</a>');
		expect(html).toContain('<img src="/moon.png" alt="The moon" loading="lazy">');
		expect(html).not.toContain('tracker.js');
	});

	it('removes comments, and appends to the document what its text handler counted', async () => {
		const html = await page();
		expect(html).not.toContain('remember to remove this');
		// Read the docs, or the Lua manual.
		expect(html.trimEnd().endsWith('<!-- 7 words in paragraphs -->')).toBe(true);
	});

	it('waits in a handler, for the snippet an element includes', async () => {
		expect(await page()).not.toContain('data-include');
		const snippets = await mf.getKVNamespace('SNIPPETS');
		await snippets.put('banner', '<aside>Lua 5.5 is out</aside>');
		expect(await page()).toContain('<img src="/moon.png" alt="The moon" loading="lazy">\n<aside>Lua 5.5 is out</aside>\n');
	});
});
