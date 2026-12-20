import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTestServer } from '@cloudflare/test-server';
import { cloudflare } from '@cloudflare/vite-plugin';
import { createBuilder, createServer } from 'vite';
import {
	afterEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { luaWorker } from '../src/vite.js';
import { luaWorker as vitestLuaWorker } from '../src/vitest.js';

import type { ViteWatcher } from '../src/vite.js';

const repoRoot = path.resolve(import.meta.dirname, '..');
const dirs: string[] = [];

function project(files: Record<string, string>, base = os.tmpdir()): string {
	fs.mkdirSync(base, { recursive: true });
	const dir = fs.mkdtempSync(path.join(base, 'workers-lua-vite-'));
	dirs.push(dir);
	for (const [file, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), content);
	}
	return dir;
}

function fakeWatcher() {
	const added: string[] = [];
	const handlers: Record<'add' | 'change' | 'unlink', ((file: string) => void)[]> = {
		add: [],
		change: [],
		unlink: [],
	};
	const watcher: ViteWatcher = {
		add(paths) {
			if (Array.isArray(paths)) {
				added.push(...(paths as string[]));
			} else {
				added.push(paths as string);
			}
		},
		on(event, listener) {
			handlers[event].push(listener);
		},
	};
	return {
		watcher,
		added,
		emit(event: 'add' | 'change' | 'unlink', file: string) {
			for (const listener of handlers[event]) {
				listener(file);
			}
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('workers-lua/vite', () => {
	it('is re-exported identically by workers-lua/vitest', () => {
		expect(vitestLuaWorker).toBe(luaWorker);
	});

	it('builds on configResolved for cloudflare.config.ts with relative root and mode', async () => {
		const outer = project({
			'worker/src/main.lua': 'return { hello = function() return "hi" end }',
			'worker/cloudflare.config.ts': [
				'import { bindings, defineConfig } from "cf/config";',
				'export default defineConfig(({ mode }) => ({',
				'\tworker: {',
				'\t\tname: "vite-cf",',
				'\t\tcompatibilityDate: "2026-12-01",',
				'\t\tentrypoint: "./build/worker.js",',
				'\t\tenv: { STAGE: bindings.text(mode ?? "dev") },',
				'\t},',
				'}));',
			].join('\n'),
		}, path.join(repoRoot, '.cache'));
		const plugin = luaWorker({ root: 'worker', aot: false, snapshot: false });
		await plugin.configResolved({ root: outer, mode: 'preview' });
		expect(fs.readFileSync(path.join(outer, 'worker', 'build', 'worker.js'), 'utf8')).toContain('["hello"]');
		expect(fs.readFileSync(path.join(outer, 'worker', 'build', 'types', 'env.lua'), 'utf8')).toContain('---@field STAGE "preview"');
	});

	it('rebuilds on change, add, unlink and config edits while ignoring tests and outside files', async () => {
		const root = project({
			'src/main.lua': 'return { ping = function() return "v1" end }',
			'src/main.test.lua': 'return {}',
			'other.lua': 'return {}',
			'wrangler.toml': 'name = "x"\n[vars]\nSTAGE = "one"\n',
		});
		const plugin = luaWorker({ aot: false, snapshot: false });
		await plugin.configResolved({ root });
		const { watcher, added, emit } = fakeWatcher();
		plugin.configureServer({ watcher });
		expect(added).toEqual([path.join(root, 'src'), path.join(root, 'wrangler.toml')]);

		// ignored files do not trigger a rebuild (even while main.lua has a syntax error on disk)
		const workerFile = path.join(root, 'build', 'worker.js');
		const errors: string[] = [];
		vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			errors.push(args.map(String).join(' '));
		});
		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return { broken = function(');
		emit('change', path.join(root, 'src', 'main.test.lua'));
		emit('change', path.join(root, 'other.lua'));

		// add a new module and require it from main.lua
		fs.writeFileSync(path.join(root, 'src', 'extra.lua'), 'return "added"');
		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'local extra = require("extra")\nreturn { added = function() return extra end }');
		emit('add', path.join(root, 'src', 'extra.lua'));
		await vi.waitFor(() => {
			expect(fs.readFileSync(workerFile, 'utf8')).toContain('["added"]');
		});
		expect(errors).toEqual([]);

		// unlink the module and remove its require
		fs.rmSync(path.join(root, 'src', 'extra.lua'));
		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return { gone = function() end }');
		emit('unlink', path.join(root, 'src', 'extra.lua'));
		await vi.waitFor(() => {
			expect(fs.readFileSync(workerFile, 'utf8')).toContain('["gone"]');
		});

		// editing the config file regenerates build/types/env.lua
		fs.writeFileSync(path.join(root, 'wrangler.toml'), 'name = "x"\n[vars]\nSTAGE = "two"\n');
		emit('change', path.join(root, 'wrangler.toml'));
		await vi.waitFor(() => {
			expect(fs.readFileSync(path.join(root, 'build', 'types', 'env.lua'), 'utf8')).toContain('---@field STAGE "two"');
		});
	});

	it('logs build errors during watch and recovers on the next valid edit', async () => {
		const root = project({
			'src/main.lua': 'return { ok = function() end }',
			'wrangler.toml': 'name = "x"\n',
		});
		const errorLogged = Promise.withResolvers<string>();
		vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			errorLogged.resolve(args.map(String).join(' '));
		});
		const plugin = luaWorker({ aot: false, snapshot: false });
		await plugin.configResolved({ root });
		const { watcher, emit } = fakeWatcher();
		plugin.configureServer({ watcher });

		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return { broken = function(');
		emit('change', path.join(root, 'src', 'main.lua'));
		expect(await errorLogged.promise).toContain('src/main.lua:1:');

		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return { recovered = function() end }');
		emit('change', path.join(root, 'src', 'main.lua'));
		await vi.waitFor(() => {
			expect(fs.readFileSync(path.join(root, 'build', 'worker.js'), 'utf8')).toContain('["recovered"]');
		});
	});

	it('wires configureVitest only in watch mode, invalidates outputs, and reruns specs', async () => {
		const root = project({
			'src/main.lua': 'local function sq(n) return n * n end\nreturn { sq = sq }',
			'wrangler.toml': 'name = "x"\n',
		});
		const plugin = luaWorker({ snapshot: false });
		await plugin.configResolved({ root });

		// watch: false attaches no watcher
		const offWatcher = fakeWatcher();
		plugin.configureVitest({
			vitest: {
				config: { watch: false },
				vite: { watcher: offWatcher.watcher },
				invalidateFile() {},
				globTestSpecifications: async () => [],
				rerunTestSpecifications: async () => {},
			},
		});
		expect(offWatcher.added).toEqual([]);

		// watch: true rebuilds, invalidates generated outputs, and reruns specs
		const onWatcher = fakeWatcher();
		const invalidated: string[] = [];
		const rerunCalled = Promise.withResolvers<{ specs: unknown; all: boolean | undefined; }>();
		const specs = [{ id: 'spec-1' }];
		plugin.configureVitest({
			vitest: {
				config: { watch: true },
				vite: { watcher: onWatcher.watcher },
				invalidateFile(file) {
					invalidated.push(path.basename(file));
				},
				globTestSpecifications: async () => specs,
				rerunTestSpecifications: async (received, all) => {
					rerunCalled.resolve({ specs: received, all });
				},
			},
		});

		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'local function cube(n) return n * n * n end\nreturn { cube = cube }');
		for (let i = 0; i < 5; i++) {
			onWatcher.emit('change', path.join(root, 'src', 'main.lua'));
		}
		expect(await rerunCalled.promise).toEqual({ specs, all: true });
		expect(invalidated.filter(file => file === 'worker.js')).toHaveLength(1);
		expect(invalidated).toEqual(expect.arrayContaining(['worker.js', 'modules.bin', 'kernels.wasm']));
	});

	it('runs end-to-end with @cloudflare/vite-plugin for dev hot-reload and build output', async () => {
		const root = project({
			'package.json': JSON.stringify({ name: 'vite-e2e', type: 'module' }),
			'cloudflare.config.ts': [
				'import { bindings, defineConfig, exports } from "cf/config";',
				'export default defineConfig({',
				'\tworker: {',
				'\t\tname: "vite-e2e",',
				'\t\tcompatibilityDate: "2026-12-01",',
				'\t\tentrypoint: "./build/worker.js",',
				'\t\tenv: { GREETING: bindings.text("from-cf-vite") },',
				'\t\texports: { Counter: exports.durableObject({ storage: "sqlite" }) },',
				'\t},',
				'});',
			].join('\n'),
			'src/main.lua': [
				'local worker = require("worker")',
				'local Counter = worker.DurableObject()',
				'function Counter:bump()',
				'\tlocal n = (self.ctx.storage:get("n") or 0) + 1',
				'\tself.ctx.storage:put("n", n)',
				'\treturn n',
				'end',
				'local function square(n) return n * n end',
				'return {',
				'\tfetch = function(_, env, ctx)',
				'\t\tlocal count = ctx.exports.Counter:getByName("a"):bump()',
				'\t\treturn worker.Response.json({ greeting = env.GREETING, sq = square(5), count = count, v = 1 })',
				'\tend,',
				'\tCounter = Counter,',
				'}',
			].join('\n'),
		}, path.join(repoRoot, '.cache'));
		const relative = (file: string) => path.relative(path.join(root, 'build'), path.join(repoRoot, file)).split(path.sep).join('/');
		const luaOptions = { imports: { runtime: relative('dist/runtime/index.js'), wasm: relative('wasm/lua.wasm') } };
		const prevRegistry = process.env.CLOUDFLARE_DEV_REGISTRY_PATH;
		process.env.CLOUDFLARE_DEV_REGISTRY_PATH = path.join(root, '.dev-registry');

		try {
			// 1. Vite dev server + @cloudflare/vite-plugin: serves requests and hot-reloads on Lua edits
			const server = await createServer({
				root,
				configFile: false,
				logLevel: 'silent',
				server: { host: '127.0.0.1', port: 0 },
				plugins: [luaWorker(luaOptions), cloudflare()],
			});
			try {
				await server.listen();
				const address = server.httpServer?.address();
				if (!address || typeof address === 'string') {
					throw new Error('expected a TCP address');
				}
				const baseUrl = `http://127.0.0.1:${address.port}`;
				const first = await fetch(baseUrl);
				expect(first.status).toBe(200);
				expect(await first.json()).toEqual({ greeting: 'from-cf-vite', sq: 25, count: 1, v: 1 });

				// edit src/main.lua and confirm Vite + @cloudflare/vite-plugin reloads the Worker
				const updated = fs.readFileSync(path.join(root, 'src', 'main.lua'), 'utf8').replace('v = 1', 'v = 2');
				fs.writeFileSync(path.join(root, 'src', 'main.lua'), updated);
				await vi.waitFor(async () => {
					const res = await fetch(baseUrl);
					const text = await res.text();
					expect(res.status, text).toBe(200);
					const body = JSON.parse(text) as { v: number; };
					expect(body.v).toBe(2);
				}, { timeout: 15000 });
			} finally {
				await server.close();
			}

			// 2. Vite build (Build Output format, as `cf build` runs it) + @cloudflare/test-server
			const prevForce = process.env.CLOUDFLARE_VITE_FORCE_BUILD_OUTPUT;
			process.env.CLOUDFLARE_VITE_FORCE_BUILD_OUTPUT = 'true';
			try {
				const builder = await createBuilder({
					root,
					configFile: false,
					logLevel: 'silent',
					plugins: [luaWorker(luaOptions), cloudflare()],
				});
				await builder.buildApp();
			} finally {
				if (prevForce === undefined) {
					delete process.env.CLOUDFLARE_VITE_FORCE_BUILD_OUTPUT;
				} else {
					process.env.CLOUDFLARE_VITE_FORCE_BUILD_OUTPUT = prevForce;
				}
			}

			const testServer = createTestServer({ workers: [{ projectDir: root }] });
			await testServer.listen();
			try {
				const res = await testServer.fetch('/');
				expect(res.status).toBe(200);
				expect(await res.json()).toEqual({ greeting: 'from-cf-vite', sq: 25, count: 1, v: 2 });
			} finally {
				await testServer.close();
			}
		} finally {
			if (prevRegistry === undefined) {
				delete process.env.CLOUDFLARE_DEV_REGISTRY_PATH;
			} else {
				process.env.CLOUDFLARE_DEV_REGISTRY_PATH = prevRegistry;
			}
		}
	}, 60000);
});
