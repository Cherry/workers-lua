// Runs a Lua program each way there is to run one: interpreted, compiled ahead of time, and by Lua as it's released.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WASI } from 'node:wasi';

import { writeCompiled } from '../../src/aot/index.js';
import { LuaVM } from '../../src/runtime/lua-vm.js';
import { wasm } from '../helpers.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const cacheDir = process.env.WORKERS_LUA_CACHE ?? path.join(root, '.cache');
const wasmFile = path.join(root, 'wasm', 'lua.wasm');

const JS_LUA = fs.readFileSync(path.join(root, 'lua', 'js.lua'), 'utf8');

type Require = (name: string) => unknown;

/** Collects garbage whenever Lua allocates: from now, as the last collection makes the settings take effect. */
const STRESS = `collectgarbage('incremental')
collectgarbage('param', 'pause', 0)
collectgarbage('param', 'stepsize', 0)
collectgarbage()
return true`;

/** The seeds a fuzz test tries: count of them from 1, or with node --run fuzz as many as there's time for. */
export function *seeds(count: number): Generator<number> {
	const first = Number(process.env.FUZZ_SEED ?? 1);
	const end = performance.now() + (Number(process.env.FUZZ_SECONDS ?? 0) * 1000);
	const least = process.env.FUZZ_SECONDS === undefined ? count : 1;
	for (let i = 0; i < least || performance.now() < end; i++) {
		yield first + i;
	}
}

/** Long enough for the seeds, and for the one that goes past the end. */
export const FUZZ_TIMEOUT = (Number(process.env.FUZZ_SECONDS ?? 0) + 120) * 1000;

export function referenceFile(name: string): string {
	const file = path.join(cacheDir, name);
	if (!fs.existsSync(file)) {
		throw new Error(`${file} is missing: node --run build:reference makes it`);
	}
	return file;
}

/** A VM with the JavaScript library, as every Worker's has. */
export function newVM(runtime: WebAssembly.Module = wasm, kernels?: WebAssembly.Module): LuaVM {
	const vm = new LuaVM(runtime, { kernels });
	vm.preload('js', JS_LUA);
	return vm;
}

/** A program's bytecode, as a build makes it. */
export function bytecode(source: Uint8Array, chunkName: string): Uint8Array {
	const vm = newVM();
	vm.preload('dump', `local js = require('js')
return function(source, name)
	return js.tobytes(string.dump(assert(load(js.frombytes(source), name, 't'))))
end`);
	const dump = (vm.global('require') as Require)('dump') as (source: Uint8Array, name: string) => Uint8Array;
	return dump(source, chunkName);
}

/** What a program compiles to ahead of time. */
export interface Compiled {
	runtime: WebAssembly.Module;
	kernels: WebAssembly.Module | undefined;
}

export function compile(chunk: Uint8Array, name: string): Compiled {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-fuzz-'));
	try {
		const { runtimeFile, kernelsFile } = writeCompiled(new Map([[name, chunk]]), dir, true, { runtimeFile: wasmFile, baseline: () => true });
		return {
			runtime: runtimeFile ? new WebAssembly.Module(fs.readFileSync(runtimeFile)) : wasm,
			kernels: kernelsFile ? new WebAssembly.Module(fs.readFileSync(kernelsFile)) : undefined,
		};
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** The log of a program (a module whose run() returns it), as bytes in a Latin-1 string. */
export function log(chunk: Uint8Array, { compiled, stressed = false }: { compiled?: Compiled; stressed?: boolean; } = {}): string {
	const vm = newVM(compiled?.runtime, compiled?.kernels);
	vm.preload('run', 'local js = require(\'js\') return function() return js.tobytes(require(\'main\').run()) end');
	vm.preload('stress', STRESS);
	vm.preload('main', chunk);
	const require = vm.global('require') as Require;
	const run = require('run') as () => Uint8Array;
	if (stressed) {
		require('stress');
	}
	return Buffer.from(run()).toString('latin1');
}

let released: WebAssembly.Module | undefined;

/** The log of a program in Lua as it's released. */
export function referenceLog(source: string): string {
	released ??= new WebAssembly.Module(fs.readFileSync(referenceFile('lua-reference.wasm')));
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-reference-'));
	try {
		fs.writeFileSync(path.join(dir, 'main.lua'), source);
		// on a coroutine, as a Worker's code always is
		fs.writeFileSync(path.join(dir, 'run.lua'), `local source = io.open('/run/main.lua', 'rb'):read('a')
local main = coroutine.wrap(assert(load(source, '@main.lua', 't')))()
local out = io.open('/run/log', 'wb')
out:write(coroutine.wrap(main.run)())
out:close()`);
		const wasi = new WASI({ version: 'preview1', args: ['lua', '/run/run.lua'], preopens: { '/run': dir }, returnOnExit: true });
		wasi.start(new WebAssembly.Instance(released, wasi.getImportObject() as WebAssembly.Imports));
		// Node never closes the preopened directory (the first descriptor after stdio), and a long run would use them all up
		wasi.wasiImport.fd_close(3);
		return fs.readFileSync(path.join(dir, 'log'), 'latin1');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** The first line where a log differs from the one expected, or undefined when they are the same. */
export function difference(expected: string, actual: string): string | undefined {
	if (expected === actual) {
		return undefined;
	}
	const wanted = expected.split('\n');
	const lines = actual.split('\n');
	const i = wanted.findIndex((line, index) => line !== lines[index]);
	return `line ${i + 1} is ${JSON.stringify(lines[i]?.slice(0, 300))}, not ${JSON.stringify(wanted[i]?.slice(0, 300))}`;
}
