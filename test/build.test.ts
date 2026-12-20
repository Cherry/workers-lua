import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
	afterEach,
	describe,
	expect,
	it,
} from 'vitest';

import { build } from '../src/build.js';
import { durableObjectClasses } from '../src/config.js';
import { createWorker } from '../src/runtime/worker.js';
import { rejection } from './helpers.js';

const dirs: string[] = [];

function project(files: Record<string, string>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-'));
	dirs.push(dir);
	for (const [file, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), content);
	}
	return dir;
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
});

describe('build', () => {
	it('keeps the library\'s line numbers but not its local names, for its frames in error stacks', async () => {
		const root = project({
			'src/main.lua': 'local worker = require(\'worker\')\nreturn { fetch = function()\n\tfor _ in worker.chunks(nil) do end\n\treturn \'\'\nend }',
			'wrangler.toml': 'name = "x"\n',
		});
		const result = build({ root });
		const worker = createWorker({ wasm: new WebAssembly.Module(fs.readFileSync(result.wasmFile)), snapshot: new Uint8Array(fs.readFileSync(result.dataFile)), main: 'main' });
		const error = await rejection(worker.handlers.fetch(new Request('http://localhost/'), {}, {}));
		expect(error.message).toMatch(/^workers-lua\/lua\/worker\.lua:\d+: attempt to index a nil value$/);
		expect(error.stack).toMatch(/\n {4}at worker\.chunks \(workers-lua\/lua\/worker\.lua:\d+\)\n {4}at main\.fetch \(src\/main\.lua:3\)\n/);
	});

	it('bundles the sources under their module names and exports the config\'s Durable Objects', () => {
		const root = project({
			'src/main.lua': 'return { Counter = { fetch = function() end } }',
			'src/lib/init.lua': 'return {}',
			'src/lib/util.lua': 'return {}',
			'wrangler.toml': 'name = "x"\n[[durable_objects.bindings]]\nname = "C"\nclass_name = "Counter"\n',
		});
		const result = build({ root });
		expect(result.modules).toEqual(expect.arrayContaining(['main', 'lib', 'lib.util', 'js', 'worker', 'worker.router']));
		expect(result.classes).toEqual([{ name: 'Counter', kind: 'DurableObject', methods: ['fetch'] }]);
		expect(fs.readFileSync(result.outFile, 'utf8')).toContain('export default worker.handlers;');
	});

	it('imports cloudflare:email only for sources that mention it', () => {
		const plain = build({ root: project({ 'src/main.lua': 'return {}', 'wrangler.toml': 'name = "x"\n' }) });
		expect(fs.readFileSync(plain.outFile, 'utf8')).not.toContain('cloudflare:email');
		const email = build({ root: project({ 'src/main.lua': 'local email = require(\'cloudflare:email\')\nreturn {}', 'wrangler.toml': 'name = "x"\n' }) });
		const output = fs.readFileSync(email.outFile, 'utf8');
		expect(output).toContain('import * as email from \'cloudflare:email\';');
		expect(output).toContain('\'cloudflare:email\': email');
	});

	it('fails when the config names a class the main module doesn\'t export', () => {
		const root = project({
			'src/main.lua': 'return {}',
			'wrangler.toml': 'name = "x"\n[[durable_objects.bindings]]\nname = "C"\nclass_name = "Counter"\n',
		});
		expect(() => build({ root })).toThrow('The wrangler config uses the class \'Counter\', which the main module doesn\'t export');
	});

	it('exports marked classes with their methods, and the default entrypoint\'s RPC methods, but none named with a leading _', () => {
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
		const result = build({ root });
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

	it('fails when Lua and the config disagree on a class\'s kind', () => {
		const root = project({
			'src/main.lua': 'return { Flow = require(\'worker\').DurableObject() }',
			'wrangler.json': '{ "workflows": [{ "name": "f", "binding": "F", "class_name": "Flow" }] }',
		});
		expect(() => build({ root })).toThrow('\'Flow\' is a DurableObject in Lua, but the wrangler config uses it as a WorkflowEntrypoint');
	});

	it('imports the npm packages the sources require, in a module of their own', () => {
		const root = project({
			// at the top level, where the build loads it without the packages
			'src/main.lua': 'local toml = require(\'npm:smol-toml\')\nreturn { parse = function(_, text) return toml.parse(text) end }',
			'src/lib.lua': 'return require "npm:@scope/name/sub"',
			'wrangler.toml': 'name = "x"\n',
		});
		const result = build({ root });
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
		expect(build({ root }).packagesFile).toBeUndefined();
		expect(fs.existsSync(path.join(root, 'build', 'packages.js'))).toBe(false);
	});

	it('falls back to the config\'s classes when the main module can\'t load in Node', () => {
		const root = project({
			'src/main.lua': 'error(\'needs workerd\')',
			'wrangler.json': '{ "durable_objects": { "bindings": [{ "name": "R", "class_name": "Room" }] } }',
		});
		const result = build({ root });
		expect(result.classes).toEqual([{ name: 'Room', kind: 'DurableObject' }]);
		expect(result.warning).toContain('needs workerd');
	});

	it('reads JSONC configs with comments', () => {
		const root = project({
			'src/main.lua': 'return { Room = {} }',
			'wrangler.jsonc': '{\n\t// a comment\n\t"durable_objects": { "bindings": [{ "name": "R", "class_name": "Room" }] },\n}',
		});
		expect(build({ root }).classes).toEqual([{ name: 'Room', kind: 'DurableObject', methods: [] }]);
	});

	it('fails on a syntax error, naming the file and line', () => {
		const root = project({ 'src/main.lua': 'return {\n\tfetch = function(\n}' });
		expect(() => build({ root })).toThrow('src/main.lua:3:');
	});

	it('fails without a main module', () => {
		const root = project({ 'src/other.lua': 'return {}' });
		expect(() => build({ root })).toThrow('No main module');
	});

	it('refuses modules that shadow the workers-lua library', () => {
		const root = project({ 'src/main.lua': 'return {}', 'src/worker.lua': 'return {}' });
		expect(() => build({ root })).toThrow('same module name as the workers-lua module \'worker\'');
	});
});
