import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import ts from 'typescript';
import {
	afterEach,
	describe,
	expect,
	it,
} from 'vitest';

import { build, watchBuild } from '../src/build.js';
import { durableObjectClasses, workerEntrypointClasses, workflowClasses } from '../src/config.js';
import { createWorker } from '../src/runtime/worker.js';
import { rejection } from './helpers.js';

const repoRoot = path.resolve(import.meta.dirname, '..');
const dirs: string[] = [];

function project(files: Record<string, string>, base = os.tmpdir()): string {
	fs.mkdirSync(base, { recursive: true });
	const dir = fs.mkdtempSync(path.join(base, 'workers-lua-'));
	dirs.push(dir);
	for (const [file, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), content);
	}
	return dir;
}

// Under the repo's .cache so cloudflare.config.ts resolves `cf/config` from node_modules
function cfProject(files: Record<string, string>): string {
	return project(files, path.join(repoRoot, '.cache'));
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('durableObjectClasses', () => {
	it('exports bound and migrated classes, but not other Workers\' or deleted ones', () => {
		expect(durableObjectClasses({
			durable_objects: { bindings: [{ class_name: 'Counter' }, { class_name: 'Elsewhere', script_name: 'other' }] },
			migrations: [
				{ new_sqlite_classes: ['Room'], new_classes: ['Old'] },
				{ renamed_classes: [{ to: 'Lobby' }], deleted_classes: ['Old'] },
			],
			env: { staging: { durable_objects: { bindings: [{ class_name: 'Staging' }] } } },
		})).toEqual(['Counter', 'Lobby', 'Room', 'Staging']);
	});

	it('follows migrations in order: a renamed class goes by its new name, and a deleted one can be made again', () => {
		expect(durableObjectClasses({
			durable_objects: { bindings: [{ class_name: 'Lobby' }] },
			migrations: [
				{ new_sqlite_classes: ['Room', 'Cache'] },
				{ renamed_classes: [{ from: 'Room', to: 'Lobby' }], deleted_classes: ['Cache'] },
				{ new_sqlite_classes: ['Cache'] },
			],
		})).toEqual(['Cache', 'Lobby']);
	});

	it('reads active classes from cloudflare.config.ts exports', () => {
		const config = {
			exports: {
				Counter: { type: 'durable-object', state: 'created' },
				Incoming: { type: 'durable-object', state: 'expecting-transfer' },
				Old: { type: 'durable-object', state: 'deleted' },
				Moved: { type: 'durable-object', state: 'renamed' },
				Gone: { type: 'durable-object', state: 'transferred' },
				Flow: { type: 'workflow' },
				Api: { type: 'worker' },
			},
		};
		expect(durableObjectClasses(config)).toEqual(['Counter', 'Incoming']);
		expect(workflowClasses(config)).toEqual(['Flow']);
		expect(workerEntrypointClasses(config)).toEqual(['Api']);
	});
});

describe('build', () => {
	it('keeps the library\'s line numbers but not its local names, for its frames in error stacks', async () => {
		const root = project({
			'src/main.lua': 'local worker = require(\'worker\')\nreturn { fetch = function()\n\tfor _ in worker.chunks(nil) do end\n\treturn \'\'\nend }',
			'wrangler.toml': 'name = "x"\n',
		});
		const result = await build({ root });
		const worker = createWorker({ wasm: new WebAssembly.Module(fs.readFileSync(result.wasmFile)), snapshot: new Uint8Array(fs.readFileSync(result.dataFile)), main: 'main' });
		const error = await rejection(worker.handlers.fetch(new Request('http://localhost/'), {}, {}));
		expect(error.message).toMatch(/^workers-lua\/lua\/worker\.lua:\d+: attempt to index a nil value$/);
		expect(error.stack).toMatch(/\n {4}at worker\.chunks \(workers-lua\/lua\/worker\.lua:\d+\)\n {4}at main\.fetch \(src\/main\.lua:3\)\n/);
	});

	it('leaves whole files when builds of a project overlap', async () => {
		const root = project({
			'src/main.lua': 'return { fetch = function() return \'ok\' end }',
			'wrangler.toml': 'name = "x"\n',
		});
		const cli = path.join(repoRoot, 'dist', 'cli.js');
		const run = promisify(execFile);
		await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, [cli, 'build'], { cwd: root })));
		const written = fs.readdirSync(path.join(root, 'build'));
		expect(written).toContain('worker.js');
		expect(written.filter(file => file.endsWith('.tmp'))).toEqual([]);
		const result = await build({ root });
		const worker = createWorker({ wasm: new WebAssembly.Module(fs.readFileSync(result.wasmFile)), snapshot: new Uint8Array(fs.readFileSync(result.dataFile)), main: 'main' });
		const response = await worker.handlers.fetch(new Request('http://localhost/'), {}, {});
		expect(await response.text()).toBe('ok');
	});

	it('bundles the sources under their module names and exports the config\'s Durable Objects', async () => {
		const root = project({
			'src/main.lua': 'return { Counter = { fetch = function() end } }',
			'src/lib/init.lua': 'return {}',
			'src/lib/util.lua': 'return {}',
			'wrangler.toml': 'name = "x"\n[[durable_objects.bindings]]\nname = "C"\nclass_name = "Counter"\n',
		});
		const result = await build({ root });
		expect(result.modules).toEqual(expect.arrayContaining(['main', 'lib', 'lib.util', 'js', 'worker', 'worker.router']));
		expect(result.classes).toEqual([{ name: 'Counter', kind: 'DurableObject', methods: ['fetch'] }]);
		expect(fs.readFileSync(result.outFile, 'utf8')).toContain('export default worker.handlers;');
	});

	it('imports cloudflare:email only for sources that mention it', async () => {
		const plain = await build({ root: project({ 'src/main.lua': 'return {}', 'wrangler.toml': 'name = "x"\n' }) });
		expect(fs.readFileSync(plain.outFile, 'utf8')).not.toContain('cloudflare:email');
		const email = await build({ root: project({ 'src/main.lua': 'local email = require(\'cloudflare:email\')\nreturn {}', 'wrangler.toml': 'name = "x"\n' }) });
		const output = fs.readFileSync(email.outFile, 'utf8');
		expect(output).toContain('import * as email from \'cloudflare:email\';');
		expect(output).toContain('\'cloudflare:email\': email');
	});

	it('fails when the config names a class the main module doesn\'t export', async () => {
		const root = project({
			'src/main.lua': 'return {}',
			'wrangler.toml': 'name = "x"\n[[durable_objects.bindings]]\nname = "C"\nclass_name = "Counter"\n',
		});
		await expect(build({ root })).rejects.toThrow('The wrangler config uses the class \'Counter\', which the main module doesn\'t export');
	});

	it('exports marked classes with their methods, and the default entrypoint\'s RPC methods, but none named with a leading _', async () => {
		const root = project({
			'src/main.lua': [
				'local worker = require(\'worker\')',
				'local Counter = worker.DurableObject()',
				'function Counter:fetch() end',
				'function Counter:increment() end',
				'function Counter:_load() end',
				'local Api = worker.WorkerEntrypoint()',
				'function Api:add(a, b) return a + b end',
				'local Flow = {}',
				'function Flow:run() end',
				'return { fetch = function() end, Counter = Counter, Api = Api, Flow = Flow, ping = function() end, _reset = function() end }',
			].join('\n'),
			'wrangler.jsonc': '{ "workflows": [{ "name": "f", "binding": "F", "class_name": "Flow" }] }',
		});
		const result = await build({ root });
		expect(result.classes).toEqual([
			{ name: 'Api', kind: 'WorkerEntrypoint', methods: ['add'] },
			{ name: 'Counter', kind: 'DurableObject', methods: ['fetch', 'increment'] },
			{ name: 'Flow', kind: 'WorkflowEntrypoint', methods: ['run'] },
		]);
		expect(result.methods).toEqual(['ping']);
		const output = fs.readFileSync(result.outFile, 'utf8');
		expect(output).toContain('export default worker.defaultEntrypoint(workers.WorkerEntrypoint, ["ping"]);');
		expect(output).toContain('export const Counter = worker.durableObject("Counter", workers.DurableObject, ["fetch","increment"]);');
	});

	it('types what it exports, for TypeScript that imports worker.js', async () => {
		const root = project({
			'src/main.lua': 'return { ping = function() end, Counter = require("worker").DurableObject() }',
			'src/index.ts': [
				'import Api, { Counter } from "../build/worker.js";',
				'export { Counter } from "../build/worker.js";',
				'export default class extends Api {}',
				'export type Counters = Record<string, Counter>;',
				'export { Missing } from "../build/worker.js";',
			].join('\n'),
		});
		await build({ root });
		const program = ts.createProgram([path.join(root, 'src', 'index.ts')], {
			strict: true,
			noEmit: true,
			target: ts.ScriptTarget.ES2024,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			types: [],
		});
		const messages = ts.getPreEmitDiagnostics(program).map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));
		expect(messages).toEqual([expect.stringContaining('has no exported member \'Missing\'')]);
	});

	it('fails when Lua and the config disagree on a class\'s kind', async () => {
		const root = project({
			'src/main.lua': 'return { Flow = require(\'worker\').DurableObject() }',
			'wrangler.json': '{ "workflows": [{ "name": "f", "binding": "F", "class_name": "Flow" }] }',
		});
		await expect(build({ root })).rejects.toThrow('\'Flow\' is a DurableObject in Lua, but the wrangler config uses it as a WorkflowEntrypoint');
	});

	it('imports the npm packages the sources require, in a module of their own', async () => {
		const root = project({
			// at the top level, where the build loads it without the packages
			'src/main.lua': 'local toml = require(\'npm:smol-toml\')\nreturn { parse = function(_, text) return toml.parse(text) end }',
			'src/lib.lua': 'return require "npm:@scope/name/sub"',
			'wrangler.toml': 'name = "x"\n',
		});
		const result = await build({ root });
		expect(result.warning).toBeUndefined();
		expect(result.methods).toEqual(['parse']);
		expect(result.packages).toEqual(['@scope/name/sub', 'smol-toml']);
		const packages = fs.readFileSync(path.join(root, 'build', 'packages.js'), 'utf8');
		expect(packages).toContain('import * as package0 from "@scope/name/sub";\nimport * as package1 from "smol-toml";');
		expect(packages).toContain('export default { "npm:@scope/name/sub": package0, "npm:smol-toml": package1 };');
		const output = fs.readFileSync(result.outFile, 'utf8');
		expect(output).toContain('import packages from \'./packages.js\';');
		expect(output).toContain('\'cloudflare:sockets\': sockets, ...packages };');

		// a build that no longer requires any leaves no module behind for wrangler to bundle
		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return {}');
		fs.rmSync(path.join(root, 'src', 'lib.lua'));
		const rebuilt = await build({ root });
		expect(rebuilt.packagesFile).toBeUndefined();
		expect(fs.existsSync(path.join(root, 'build', 'packages.js'))).toBe(false);
	});

	it('falls back to the config\'s classes when the main module can\'t load in Node', async () => {
		const root = project({
			'src/main.lua': 'error(\'needs workerd\')',
			'wrangler.json': '{ "durable_objects": { "bindings": [{ "name": "R", "class_name": "Room" }] } }',
		});
		const result = await build({ root });
		expect(result.classes).toEqual([{ name: 'Room', kind: 'DurableObject' }]);
		expect(result.warning).toContain('needs workerd');
	});

	it('reads JSONC configs with comments', async () => {
		const root = project({
			'src/main.lua': 'return { Room = {} }',
			'wrangler.jsonc': '{\n\t// a comment\n\t"durable_objects": { "bindings": [{ "name": "R", "class_name": "Room" }] },\n}',
		});
		const result = await build({ root });
		expect(result.classes).toEqual([{ name: 'Room', kind: 'DurableObject', methods: [] }]);
	});

	it('reads cloudflare.config.ts exports and function configs with --mode', async () => {
		const root = cfProject({
			'src/main.lua': [
				'return {',
				'\tfetch = function() return "ok" end,',
				'\tCounter = { increment = function() end },',
				'\tFlow = { run = function() end },',
				'\tApi = { ping = function() end },',
				'}',
			].join('\n'),
			'cloudflare.config.ts': [
				'import { bindings, defineConfig, exports } from "cf/config";',
				'export default defineConfig(({ mode }) => ({',
				'\tworker: {',
				'\t\tname: "cf-test",',
				'\t\tcompatibilityDate: "2026-12-01",',
				'\t\tentrypoint: "./build/worker.js",',
				'\t\tenv: { MODE: bindings.text(mode ?? "default") },',
				'\t\texports: {',
				'\t\t\tCounter: exports.durableObject({ storage: "sqlite" }),',
				'\t\t\tOld: exports.durableObject({ state: "deleted" }),',
				'\t\t\tFlow: exports.workflow({ name: "my-flow" }),',
				'\t\t\tApi: exports.worker(),',
				'\t\t},',
				'\t},',
				'}));',
			].join('\n'),
		});
		const result = await build({ root, mode: 'staging', aot: false, snapshot: false });
		expect(result.classes).toEqual([
			{ name: 'Api', kind: 'WorkerEntrypoint', methods: ['ping'] },
			{ name: 'Counter', kind: 'DurableObject', methods: ['increment'] },
			{ name: 'Flow', kind: 'WorkflowEntrypoint', methods: ['run'] },
		]);
		const envFile = fs.readFileSync(path.join(root, 'build', 'types', 'env.lua'), 'utf8');
		expect(envFile).toContain('-- Generated by workers-lua from cloudflare.config.ts:');
		expect(envFile).toContain('---@field MODE "staging"');
		expect(envFile).toContain('---@class Exports\n---@field Api Fetcher\n---@field Counter DurableObjectNamespace\n---@field Flow Workflow\n');
	});

	it('names cloudflare.config.ts when a declared export is missing or mismatched', async () => {
		const missing = cfProject({
			'src/main.lua': 'return {}',
			'cloudflare.config.ts': [
				'import { defineConfig, exports } from "cf/config";',
				'export default defineConfig({ worker: { name: "x", compatibilityDate: "2026-12-01", exports: { Room: exports.durableObject({ storage: "sqlite" }) } } });',
			].join('\n'),
		});
		await expect(build({ root: missing, aot: false, snapshot: false })).rejects.toThrow('cloudflare.config.ts uses the class \'Room\', which the main module doesn\'t export');

		const mismatch = cfProject({
			'src/main.lua': 'return { Flow = require(\'worker\').DurableObject() }',
			'cloudflare.config.ts': [
				'import { defineConfig, exports } from "cf/config";',
				'export default defineConfig({ worker: { name: "x", compatibilityDate: "2026-12-01", exports: { Flow: exports.workflow({ name: "flow" }) } } });',
			].join('\n'),
		});
		await expect(build({ root: mismatch, aot: false, snapshot: false })).rejects.toThrow('\'Flow\' is a DurableObject in Lua, but cloudflare.config.ts uses it as a WorkflowEntrypoint');
	});

	it('prefers cloudflare.config.ts over wrangler.jsonc unless --config selects wrangler', async () => {
		const root = cfProject({
			'src/main.lua': 'return { CfObj = {}, WranglerObj = {} }',
			'cloudflare.config.ts': [
				'import { defineConfig, exports } from "cf/config";',
				'export default defineConfig({ worker: { name: "cf", compatibilityDate: "2026-12-01", exports: { CfObj: exports.durableObject({ storage: "sqlite" }) } } });',
			].join('\n'),
			'wrangler.jsonc': '{ "name": "wrangler", "durable_objects": { "bindings": [{ "name": "W", "class_name": "WranglerObj" }] } }',
		});
		const fromCf = await build({ root, aot: false, snapshot: false });
		expect(fromCf.classes).toEqual([{ name: 'CfObj', kind: 'DurableObject', methods: [] }]);
		const fromWrangler = await build({ root, config: 'wrangler.jsonc', aot: false, snapshot: false });
		expect(fromWrangler.classes).toEqual([{ name: 'WranglerObj', kind: 'DurableObject', methods: [] }]);
	});

	it('falls back to cloudflare.config.ts exports when the main module can\'t load in Node', async () => {
		const root = cfProject({
			'src/main.lua': 'error("needs workerd")',
			'cloudflare.config.ts': [
				'import { defineConfig, exports } from "cf/config";',
				'export default defineConfig({',
				'\tworker: {',
				'\t\tname: "fallback",',
				'\t\tcompatibilityDate: "2026-12-01",',
				'\t\texports: {',
				'\t\t\tRoom: exports.durableObject({ storage: "sqlite" }),',
				'\t\t\tFlow: exports.workflow({ name: "flow" }),',
				'\t\t\tApi: exports.worker(),',
				'\t\t},',
				'\t},',
				'});',
			].join('\n'),
		});
		const result = await build({ root, aot: false, snapshot: false });
		expect(result.classes).toEqual([
			{ name: 'Room', kind: 'DurableObject' },
			{ name: 'Flow', kind: 'WorkflowEntrypoint', methods: ['run'] },
			{ name: 'Api', kind: 'WorkerEntrypoint' },
		]);
		expect(result.warning).toContain('cloudflare.config.ts');
	});

	it('fails on a syntax error, naming the file and line', async () => {
		const root = project({ 'src/main.lua': 'return {\n\tfetch = function(\n}' });
		await expect(build({ root })).rejects.toThrow('src/main.lua:3:');
	});

	it('fails without a main module', async () => {
		const root = project({ 'src/other.lua': 'return {}' });
		await expect(build({ root })).rejects.toThrow('No main module');
	});

	it('refuses modules that shadow the workers-lua library', async () => {
		const root = project({ 'src/main.lua': 'return {}', 'src/worker.lua': 'return {}' });
		await expect(build({ root })).rejects.toThrow('same module name as the workers-lua module \'worker\'');
	});
});

describe('watchBuild', () => {
	it('builds without callbacks', async () => {
		const root = project({ 'src/main.lua': 'return { one = function() end }' });
		const handle = await watchBuild({ root, aot: false, snapshot: false });
		try {
			expect(fs.existsSync(path.join(root, 'build', 'worker.js'))).toBe(true);
		} finally {
			handle.close();
		}
	});

	it('rebuilds on Lua and config edits and recovers from errors', async () => {
		const root = project({
			'src/main.lua': 'return { one = function() end }',
			'wrangler.toml': 'name = "x"\n[vars]\nSTAGE = "first"\n',
		});
		const builds: string[][] = [];
		const waiters: ((methods: string[]) => void)[] = [];
		const nextBuild = () => new Promise<string[]>((resolve) => {
			const existing = builds.shift();
			if (existing) {
				resolve(existing);
			} else {
				waiters.push(resolve);
			}
		});
		const errorSeen = Promise.withResolvers<unknown>();
		const handle = await watchBuild({ root, aot: false, snapshot: false }, {
			onBuild(result) {
				const waiter = waiters.shift();
				if (waiter) {
					waiter(result.methods);
				} else {
					builds.push(result.methods);
				}
			},
			onError(error) {
				errorSeen.resolve(error);
			},
		});
		try {
			expect(await nextBuild()).toEqual(['one']);

			// syntax error reports via onError, then recovers on next valid edit
			fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return { broken = function(');
			expect(await errorSeen.promise).toBeInstanceOf(Error);

			const recovered = nextBuild();
			fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return { two = function() end }');
			expect(await recovered).toEqual(['two']);

			// config edit regenerates env.lua
			const configRebuilt = nextBuild();
			fs.writeFileSync(path.join(root, 'wrangler.toml'), 'name = "x"\n[vars]\nSTAGE = "second"\n');
			await configRebuilt;
			expect(fs.readFileSync(path.join(root, 'build', 'types', 'env.lua'), 'utf8')).toContain('---@field STAGE "second"');
		} finally {
			handle.close();
		}
	});
});
