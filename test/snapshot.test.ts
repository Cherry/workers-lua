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
import { LuaVM, SnapshotMismatchError, createWorker } from '../src/runtime/index.js';

import type { LuaWorker } from '../src/runtime/index.js';

const root = path.resolve(import.meta.dirname, '..');
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

interface Built {
	wasmFile: string;
	snapshot: Uint8Array;
	kernels?: WebAssembly.Module;
}

function createProject(main: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-'));
	dirs.push(dir);
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'main.lua'), main);
	return dir;
}

// Builds a project and returns what its worker.js would import
async function buildIn(dir: string): Promise<Built> {
	const result = await build({ root: dir });
	expect(result.snapshot).toBe(true);
	const kernels = result.kernelsFile ? new WebAssembly.Module(fs.readFileSync(result.kernelsFile)) : undefined;
	return { wasmFile: result.wasmFile, snapshot: new Uint8Array(fs.readFileSync(result.dataFile)), kernels };
}

async function buildProject(main: string): Promise<Built> {
	return buildIn(createProject(main));
}

function start({ wasmFile, snapshot, kernels }: Built): LuaWorker {
	return createWorker({ wasm: new WebAssembly.Module(fs.readFileSync(wasmFile)), snapshot, kernels, main: 'main' });
}

async function get(worker: LuaWorker, url = 'http://localhost/'): Promise<string> {
	const response = await worker.handlers.fetch(new Request(url), {}, {});
	return response.text();
}

describe('snapshots', () => {
	it('starts Workers that route requests like a booted one', async () => {
		const built = await buildProject(`
			local worker = require('worker')
			local router = require('worker.router').new()
			router:get('/hello/:name', function(_, route)
				return worker.Response.json({ greeting = 'Hello, ' .. route.params.name, n = #route.url.pathname })
			end)
			return router`);
		expect(JSON.parse(await get(start(built), 'http://localhost/hello/lua'))).toEqual({ greeting: 'Hello, lua', n: 10 });
	});

	it('produces identical bytes when a project is built again', async () => {
		const dir = createProject('return { fetch = function() return \'same\' end }');
		const first = await buildIn(dir);
		const second = await buildIn(dir);
		expect(Buffer.from(first.snapshot).equals(Buffer.from(second.snapshot))).toBe(true);
	});

	it('gives each project its own seed for string hashes', async () => {
		const main = 'return { fetch = function() return \'same\' end }';
		const first = await buildProject(main);
		const second = await buildProject(main);
		expect(Buffer.from(first.snapshot).equals(Buffer.from(second.snapshot))).toBe(false);
	});

	it('runs the main module\'s top level in each Worker, with math.random seeded afresh', async () => {
		const built = await buildProject(`
			local drawn = math.random(1, 1000000000)
			return { fetch = function() return tostring(drawn) .. ' ' .. math.random(1, 1000000000) end }`);
		const [first, second] = await Promise.all([get(start(built)), get(start(built))]);
		expect(first).not.toBe(second);
	});

	it('refuses a snapshot recorded with another lua.wasm', async () => {
		const built = await buildProject('return { fetch = function() return \'hi\' end }');
		const other = path.join(root, 'wasm', path.basename(built.wasmFile) === 'lua.wasm' ? 'lua-core.wasm' : 'lua.wasm');
		await expect(get(start({ ...built, wasmFile: other }))).rejects.toThrow(SnapshotMismatchError);
	});

	it('refuses to replay when JavaScript gives Lua other values than it recorded', async () => {
		const built = await buildProject('return { fetch = function() return \'hi\' end }');
		// the module name the runtime requires, as the replayed host call reads it
		const recorded = new TextEncoder().encode('"worker.runtime"');
		const at = Buffer.from(built.snapshot).indexOf(recorded);
		expect(at).toBeGreaterThan(0);
		const tampered = new Uint8Array(built.snapshot);
		tampered.set(new TextEncoder().encode('"worker.runtimf"'), at);
		await expect(get(start({ ...built, snapshot: tampered }))).rejects.toThrow(SnapshotMismatchError);
	});

	const FIB = `
		local function fib(n) if n < 2 then return n end return fib(n - 1) + fib(n - 2) end
		return { fetch = function() return tostring(fib(20)) end }`;

	it('runs compiled functions in a Worker started from it', async () => {
		const built = await buildProject(FIB);
		expect(built.kernels).toBeDefined();
		// the calls the Worker makes on its first request, which the snapshot replays
		const vm = new LuaVM(new WebAssembly.Module(fs.readFileSync(built.wasmFile)), { snapshot: built.snapshot, kernels: built.kernels });
		const require = vm.global('require') as (name: string) => unknown;
		require('worker.runtime');
		vm.live();
		const main = require('main') as { fetch: () => string; };
		expect(main.fetch()).toBe('6765');
		expect(vm.kernelRuns()).toBeGreaterThan(0);
	});

	it('refuses a snapshot recorded with compiled functions, without them', async () => {
		const built = await buildProject(FIB);
		await expect(get(start({ ...built, kernels: undefined }))).rejects.toThrow(SnapshotMismatchError);
	});
});

describe('Lua\'s compiler', () => {
	it('is left out when the sources don\'t load source, which still loads precompiled chunks', async () => {
		// the build looks for load by name, so this hides it
		const built = await buildProject(`
			local loadChunk = _ENV['lo' .. 'ad']
			return { fetch = function()
				local compiled = loadChunk(string.dump(function() return 7 end))
				local failed, message = loadChunk('return 1')
				return tostring(compiled()) .. '|' .. tostring(failed) .. '|' .. message
			end }`);
		expect(path.basename(built.wasmFile)).toBe('lua-core.wasm');
		const text = await get(start(built));
		const [result, failed, message] = text.split('|', 3);
		expect([result, failed]).toEqual(['7', 'nil']);
		expect(message).toContain('this Worker doesn\'t include Lua\'s compiler');
	});

	it('is included when the sources call load', async () => {
		const built = await buildProject('return { fetch = function() return tostring(load(\'return 6 * 7\')()) end }');
		expect(path.basename(built.wasmFile)).toBe('lua.wasm');
		expect(await get(start(built))).toBe('42');
	});
});
