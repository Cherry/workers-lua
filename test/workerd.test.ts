// Runs the example Worker in workerd (through Miniflare), as wrangler would, built from this checkout.
import path from 'node:path';

import { Miniflare, convertV4MiniflareOptions, kCurrentWorker } from 'miniflare';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { build } from '../src/build.js';

const root = path.resolve(import.meta.dirname, '..');
const example = path.join(root, 'examples', 'hello');

let mf: Miniflare;

beforeAll(async () => {
	const outDir = path.join(example, 'build');
	// relative imports, since Miniflare loads modules from disk without resolving packages
	const relative = (file: string) => path.relative(outDir, path.join(root, file)).split(path.sep).join('/');
	const { outFile, dataFile, wasmFile, kernelsFile } = await build({
		root: example,
		imports: { runtime: relative('dist/runtime/index.js'), wasm: relative('wasm/lua.wasm') },
	});
	mf = new Miniflare(convertV4MiniflareOptions({
		modulesRoot: root,
		modules: [
			{ type: 'ESModule', path: outFile },
			{ type: 'Data', path: dataFile },
			{ type: 'ESModule', path: path.join(root, 'dist', 'runtime', 'index.js') },
			{ type: 'CompiledWasm', path: wasmFile },
			...(kernelsFile ? [{ type: 'CompiledWasm' as const, path: kernelsFile }] : []),
		],
		compatibilityDate: '2026-12-01',
		bindings: { GREETING_FROM: 'Lua' },
		serviceBindings: { GREETER: { name: kCurrentWorker, entrypoint: 'Greeter' }, SELF: kCurrentWorker },
		durableObjects: { COUNTER: { className: 'Counter', useSQLite: true } },
	}));
	await mf.ready;
});

afterAll(async () => {
	await mf?.dispose();
});

describe('the example Worker in workerd', () => {
	it('answers from Lua', async () => {
		const response = await mf.dispatchFetch('http://localhost/');
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
		expect(await response.text()).toBe('Hello from Lua 5.5!');
		// set by the router's middleware
		expect(response.headers.get('x-powered-by')).toBe('Lua');
	});

	it('routes with parameters and returns JSON', async () => {
		const response = await mf.dispatchFetch('http://localhost/hello/w%C3%B6rld');
		expect(await response.json()).toEqual({ greeting: 'Hello, wörld!' });
	});

	it('reads a request body', async () => {
		const response = await mf.dispatchFetch('http://localhost/echo', {
			method: 'POST',
			body: JSON.stringify({ name: 'lua', items: [1, 2, 3] }),
		});
		expect(await response.json()).toEqual({ name: 'lua', items: 3 });
	});

	it('answers 404 and 405 for unrouted requests', async () => {
		const missing = await mf.dispatchFetch('http://localhost/nope');
		expect(missing.status).toBe(404);
		await missing.arrayBuffer();
		const wrongMethod = await mf.dispatchFetch('http://localhost/', { method: 'DELETE' });
		expect(wrongMethod.status).toBe(405);
		await wrongMethod.arrayBuffer();
	});

	it('catches Lua errors with pcall', async () => {
		const ok = await mf.dispatchFetch('http://localhost/divide/7/2');
		expect(await ok.json()).toEqual({ result: 3 });
		const failed = await mf.dispatchFetch('http://localhost/divide/7/0');
		expect(failed.status).toBe(400);
		expect(await failed.text()).toBe('src/main.lua:34: attempt to divide by zero');
	});

	it('runs a Durable Object written in Lua, keeping its storage between requests', async () => {
		const first = await mf.dispatchFetch('http://localhost/counter/a');
		expect(await first.json()).toEqual({ count: 1 });
		const second = await mf.dispatchFetch('http://localhost/counter/a');
		expect(await second.json()).toEqual({ count: 2 });
		const other = await mf.dispatchFetch('http://localhost/counter/b');
		expect(await other.json()).toEqual({ count: 1 });
	});

	it('calls a Durable Object\'s methods by RPC', async () => {
		const response = await mf.dispatchFetch('http://localhost/counter/rpc?by=5');
		expect(await response.json()).toEqual({ count: 5 });
		const again = await mf.dispatchFetch('http://localhost/counter/rpc?by=2');
		expect(await again.json()).toEqual({ count: 7 });
	});

	it('calls a WorkerEntrypoint over a service binding', async () => {
		const response = await mf.dispatchFetch('http://localhost/greet/you');
		expect(await response.text()).toBe('Hello, you, from Lua');
	});

	it('answers RPC calls to the default entrypoint', async () => {
		const self = await mf.getBindings<{ SELF: { ping(): Promise<string>; }; }>();
		expect(await self.SELF.ping()).toBe('pong');
	});

	it('streams a response', async () => {
		const response = await mf.dispatchFetch('http://localhost/stream');
		expect(await response.text()).toBe('chunk 1\nchunk 2\nchunk 3\n');
	});

	it('reads and sets cookies', async () => {
		const response = await mf.dispatchFetch('http://localhost/cookies', { headers: { cookie: 'a=b; visits=2' } });
		expect(await response.text()).toBe('visit 3');
		expect(response.headers.get('set-cookie')).toBe('visits=3; Path=/; HttpOnly');
	});

	it('hashes with Web Crypto', async () => {
		const response = await mf.dispatchFetch('http://localhost/sha256/abc');
		expect(await response.text()).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
	});

	it('accepts a WebSocket and answers its messages from Lua', async () => {
		const response = await mf.dispatchFetch('http://localhost/ws', { headers: { upgrade: 'websocket' } });
		const socket = response.webSocket;
		if (!socket) {
			throw new Error('expected a WebSocket');
		}
		socket.accept();
		const reply = new Promise<unknown>((resolve) => {
			socket.addEventListener('message', event => resolve(event.data));
		});
		socket.send('hi');
		expect(await reply).toBe('echo: hi');
		socket.close();
	});
});

describe('a Workflow in workerd', () => {
	let flows: Miniflare;

	beforeAll(async () => {
		const fixture = path.join(root, 'test', 'fixtures', 'workflow');
		const outDir = path.join(fixture, 'build');
		const relative = (file: string) => path.relative(outDir, path.join(root, file)).split(path.sep).join('/');
		const { outFile, dataFile, wasmFile, kernelsFile } = await build({
			root: fixture,
			imports: { runtime: relative('dist/runtime/index.js'), wasm: relative('wasm/lua.wasm') },
		});
		flows = new Miniflare(convertV4MiniflareOptions({
			modulesRoot: root,
			modules: [
				{ type: 'ESModule', path: outFile },
				{ type: 'Data', path: dataFile },
				{ type: 'ESModule', path: path.join(root, 'dist', 'runtime', 'index.js') },
				{ type: 'CompiledWasm', path: wasmFile },
				...(kernelsFile ? [{ type: 'CompiledWasm' as const, path: kernelsFile }] : []),
			],
			compatibilityDate: '2026-12-01',
			bindings: { FROM: 'Lua' },
			workflows: { FLOW: { name: 'flow', className: 'Flow' } },
		}));
		await flows.ready;
	});

	afterAll(async () => {
		await flows?.dispose();
	});

	it('lets Lua require the cloudflare: modules', async () => {
		const response = await flows.dispatchFetch('http://localhost/');
		expect(await response.text()).toBe('function function');
	});

	it('runs its steps and returns its output', async () => {
		interface Instance { status(): Promise<{ status: string; output?: unknown; error?: unknown; }>; }
		const { FLOW } = await flows.getBindings<{ FLOW: { create(options: unknown): Promise<Instance>; }; }>();
		const instance = await FLOW.create({ params: { n: 20 } });
		await vi.waitFor(async () => {
			expect(await instance.status()).toMatchObject({ status: 'complete', output: { total: 41, from: 'Lua' } });
		}, { timeout: 10000, interval: 50 });
	});
});
