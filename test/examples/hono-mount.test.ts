import path from 'node:path';

import ts from 'typescript';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'vitest';

import { exampleDir, startExample } from './helpers.js';

import type { Miniflare } from 'miniflare';

let mf: Miniflare;

beforeAll(async () => {
	mf = await startExample('hono-mount');
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the hono-mount example', () => {
	it('answers its own routes in Hono, and those under /lua in Lua', async () => {
		const home = await mf.dispatchFetch('http://localhost/');
		expect(await home.text()).toBe('This is Hono');
		const user = await mf.dispatchFetch('http://localhost/lua/users/42');
		expect(await user.json()).toEqual({ id: '42', name: 'user-42' });
		const unmounted = await mf.dispatchFetch('http://localhost/users/42');
		expect(unmounted.status).toBe(404);
	});

	it('type checks its import of the Lua Worker', () => {
		const program = ts.createProgram([path.join(exampleDir('hono-mount'), 'src', 'index.ts')], {
			strict: true,
			noEmit: true,
			skipLibCheck: true,
			target: ts.ScriptTarget.ES2024,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			types: [],
		});
		expect(ts.getPreEmitDiagnostics(program).map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'))).toEqual([]);
	});
});
