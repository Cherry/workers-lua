// Checks that functions compiled ahead of time give the interpreter's results, and when the build compiles them.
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
import { wasm } from './helpers.js';

import type { BuildResult } from '../src/build.js';

const fixture = path.resolve(import.meta.dirname, 'fixtures', 'aot');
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

function load(modules: Map<string, Uint8Array>, kernelsFile?: string): { vm: LuaVM; main: Exports; } {
	const vm = new LuaVM(wasm, { kernels: kernelsFile ? new WebAssembly.Module(fs.readFileSync(kernelsFile)) : undefined });
	for (const [name, chunk] of modules) {
		vm.preload(name, chunk);
	}
	const main = vm.global('require')?.('main') as Exports;
	return { vm, main };
}

describe('ahead-of-time kernels', () => {
	it('give the interpreter\'s results for every operation, edge case and way of calling them', async () => {
		const result = await build({ root: fixture, snapshot: false });
		expect(result.kernelsFile).toBeDefined();
		const modules = bytecode(result);
		const interpreted = load(modules).main.run?.();
		const compiled = load(modules, result.kernelsFile);
		const output = compiled.main.run?.();
		expect(typeof output).toBe('string');
		// compare line by line so a failure shows the call that differs
		expect(String(output).split('\n')).toEqual(String(interpreted).split('\n'));
		expect(compiled.vm.kernelRuns()).toBeGreaterThan(100000);
	}, 60000);

	it('doesn\'t compile a function whose callee may be reassigned or not yet assigned', async () => {
		const { kernels } = await build({ root: fixture });
		const names = kernels.map(kernel => kernel.name);
		expect(names).toEqual(expect.arrayContaining(['fib', 'fib2', 'ack', 'twice', 'mandel', 'primes', 'loopsum', 'wide']));
		expect(names).not.toContain('callsreassigned');
		expect(names).not.toContain('callsmaybe');
	}, 30000);

	it('runs changed bytecode in the interpreter rather than with stale kernels', async () => {
		const old = await build({ root: fixture });
		const root = project('local function f(n) return n * 3 end\nreturn { f = function(n) return f(n) end }');
		const changed = await build({ root, aot: false, snapshot: false });
		const { vm, main } = load(bytecode(changed), old.kernelsFile);
		expect(main.f?.(5)).toBe(15);
		expect(vm.kernelRuns()).toBe(0);
	}, 30000);

	it('leaves worker.js as it was when no function compiles, and removes a stale kernels.wasm', async () => {
		const root = project('local function f(n) return n * 2 end\nreturn { f = function(n) return f(n) end }');
		const first = await build({ root });
		expect(first.kernels.length).toBeGreaterThan(0);
		expect(fs.readFileSync(first.outFile, 'utf8')).toContain('import kernels from \'./kernels.wasm\';');
		fs.writeFileSync(path.join(root, 'src', 'main.lua'), 'return { f = function(s) return s .. "!" end }');
		const second = await build({ root });
		expect(second.kernels).toEqual([]);
		expect(second.kernelsFile).toBeUndefined();
		expect(fs.existsSync(path.join(path.dirname(second.outFile), 'kernels.wasm'))).toBe(false);
		const before = fs.readFileSync(second.outFile, 'utf8');
		await build({ root, aot: false });
		expect(before).toBe(fs.readFileSync(second.outFile, 'utf8'));
	}, 30000);
});
