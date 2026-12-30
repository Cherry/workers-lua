// Checks that functions compiled by src/aot/baseline.ts give the interpreter's results.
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
import { LuaVM } from '../src/runtime/lua-vm.js';
import { createWorker } from '../src/runtime/worker.js';
import { wasm } from './helpers.js';

import type { BuildResult } from '../src/build.js';

const fixture = path.resolve(import.meta.dirname, 'fixtures', 'baseline');
const dirs: string[] = [];

function project(main: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-'));
	dirs.push(dir);
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'main.lua'), main);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/** The bytecode of each module, as the built worker.js reads it from modules.bin. */
function bytecode(result: BuildResult): Map<string, Uint8Array> {
	const source = fs.readFileSync(result.outFile, 'utf8');
	const index = JSON.parse(/const index = (\{[^}]*\});/.exec(source)?.[1] ?? '{}') as Record<string, [number, number]>;
	const bin = fs.readFileSync(result.dataFile);
	return new Map(Object.entries(index).map(([name, [offset, length]]) => [name, bin.subarray(offset, offset + length)]));
}

type Exports = Record<string, ((...args: unknown[]) => unknown) | undefined>;

// in the runtime the build linked compiled functions into, or the plain one
function load(modules: Map<string, Uint8Array>, result?: BuildResult): { vm: LuaVM; main: Exports; } {
	const runtime = result ? new WebAssembly.Module(fs.readFileSync(result.wasmFile)) : wasm;
	const vm = new LuaVM(runtime, { kernels: result?.kernelsFile ? new WebAssembly.Module(fs.readFileSync(result.kernelsFile)) : undefined });
	for (const [name, chunk] of modules) {
		vm.preload(name, chunk);
	}
	const main = vm.global('require')?.('main') as Exports;
	return { vm, main };
}

describe('compiled functions', () => {
	it('give the interpreter\'s results for every operation, metamethod, call, yield and error', async () => {
		const result = await build({ root: fixture, snapshot: false });
		expect(path.basename(result.wasmFile)).toBe('lua-core.wasm');
		expect(path.dirname(result.wasmFile)).toBe(path.join(fixture, 'build'));
		const modules = bytecode(result);
		const interpreted = load(modules).main.run?.();
		const compiled = load(modules, result);
		const output = compiled.main.run?.();
		expect(String(output)).not.toContain('E: ');
		// compare line by line so a failure shows the value that differs
		expect(String(output).split('\n')).toEqual(String(interpreted).split('\n'));
		expect(compiled.vm.compiledRuns()).toBeGreaterThan(1000);
	}, 60000);

	it('reads individual bytes, including replaced functions and out-of-range indices', async () => {
		const root = project(`
			local function read(s, i)
				local b = string.byte(s, i)
				return b or 'none'
			end
			return { run = function()
				local s = string.char(0, 127, 255)
				local out = {}
				for i = -4, 4 do out[#out + 1] = read(s, i) end
				out[#out + 1] = read(s:rep(200), 600)
				out[#out + 1] = read(s, '2')
				local saved = string.byte
				string.byte = function(_, i) return i + 10 end
				out[#out + 1] = read(s, 1)
				string.byte = saved
				return table.concat(out, ',')
			end }
		`);
		const result = await build({ root, snapshot: false });
		expect(load(bytecode(result), result).main.run?.()).toBe('none,0,127,255,none,0,127,255,none,255,127,11');
	});

	it('keeps what a function holds after a <close> variable\'s block ends, whatever its __close leaves on the stack', async () => {
		const root = project(`
			local function object(value)
				return setmetatable({ value = value }, { __close = function(self) self.value = nil end })
			end
			return { run = function()
				do local c <close> = object(37) local function f() end local v = 14 end
				local x = object(math.floor(2))
				do local c <close> = object(33) local v = -2 end
				local y = object(6)
				return x.value .. ' ' .. y.value
			end }
		`);
		const result = await build({ root, snapshot: false });
		const compiled = load(bytecode(result), result);
		expect(compiled.main.run?.()).toBe('2 6');
		expect(compiled.vm.compiledRuns()).toBeGreaterThan(0);
	});

	it('fills dense arrays while respecting bounds, sparse keys, and __newindex', async () => {
		const root = project(`
			return { run = function()
				local t = {}
				for i = 1, 1000 do t[i] = i end
				local last = t[1000]
				for i = 1, 999 do t[i] = 'a' end
				local first = t[1]
				for i = 1, 998 do t[i] = false end
				for i = 1, 500 do t[i] = nil end
				local writes = 0
				setmetatable(t, { __newindex = function() writes = writes + 1 end })
				for i = 1, 1002 do t[i] = true end
				local parts = {}
				for i = -2, 2 do parts[#parts + 1] = 'x' .. i end
				local sparse = {}
				for i = 1, 5, 2 do sparse[i] = i end
				return table.concat({ last, first, writes, tostring(t[1]), tostring(t[501]),
					table.concat(parts, ','), tostring(sparse[2]), sparse[5] }, ' ')
			end }
		`);
		const result = await build({ root, snapshot: false });
		const modules = bytecode(result);
		expect(load(modules, result).main.run?.()).toBe('1000 a 502 nil true x-2,x-1,x0,x1,x2 nil 5');
	}, 30000);

	it('run in a Worker started from a snapshot, through requests that await', async () => {
		const root = project(`
			local worker = require('worker')
			return {
				fetch = function(_, env)
					local parts = {}
					for i = 1, 5 do
						parts[#parts + 1] = env.KV:get('k' .. i) .. ':' .. i
					end
					return worker.Response.text(table.concat(parts, ','))
				end,
			}
		`);
		const result = await build({ root });
		expect(result.snapshot).toBe(true);
		expect(fs.readFileSync(result.outFile, 'utf8')).toContain('import wasm from "./lua-core.wasm";');
		const worker = createWorker({
			wasm: new WebAssembly.Module(fs.readFileSync(result.wasmFile)),
			snapshot: new Uint8Array(fs.readFileSync(result.dataFile)),
			main: 'main',
		});
		const env = { KV: { get: async (key: string) => `v${key}` } };
		const response = await worker.handlers.fetch(new Request('http://localhost/'), env, {});
		expect(await response.text()).toBe('vk1:1,vk2:2,vk3:3,vk4:4,vk5:5');
	}, 30000);

	it('go on in a loop whose body made the stack grow', async () => {
		// only a new state's stack is small enough for the first call to move it
		const root = project(`
			local function flatten(value, out)
				if type(value) == 'table' then
					for _, item in ipairs(value) do flatten(item, out) end
				else
					out[#out + 1] = tostring(value)
				end
			end
			return { run = function()
				local out, rows = {}, {}
				for i = 1, 5 do rows[i] = { i, { 'a', { 'b' }, 'c' } } end
				flatten(rows, out)
				return table.concat(out, ' ')
			end }
		`);
		const result = await build({ root, snapshot: false });
		const { main } = load(bytecode(result), result);
		expect(main.run?.()).toBe('1 a b c 2 a b c 3 a b c 4 a b c 5 a b c');
	}, 30000);

	it('go on after an error that a function called from JavaScript catches', async () => {
		// inside a coroutine, which JavaScript's calls run in, catching an error leaves none of the wasm frames
		const root = project(`
			return { run = function()
				local caught = 0
				for i = 1, 10 do
					if not pcall(error, 'e') then caught = caught + i end
				end
				return caught
			end }
		`);
		const result = await build({ root, snapshot: false });
		const { main } = load(bytecode(result), result);
		expect(main.run?.()).toBe(55);
	}, 30000);

	it('leave out main chunks', async () => {
		const root = project(`
			local t = {}
			for i = 1, 3 do t[i] = i end
			return { join = function(s) return s .. #t end }
		`);
		const result = await build({ root, snapshot: false });
		const { vm, main } = load(bytecode(result), result);
		expect(vm.compiledRuns()).toBe(0);
		expect(main.join?.('a')).toBe('a3');
		expect(vm.compiledRuns()).toBe(1);
	}, 30000);
});
