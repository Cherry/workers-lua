// Times a lua.wasm build in Node: compiling it, the first request (booting the VM and loading the modules), CPU-bound
// Lua and request overhead. Usage: node bench/vm.ts [path/to/lua.wasm]
import fs from 'node:fs';
import path from 'node:path';

import { createWorker } from '../dist/runtime/index.js';

const root = path.resolve(import.meta.dirname, '..');
const wasmFile = process.argv[2] ?? path.join(root, 'wasm', 'lua.wasm');

function library(dir: string, prefix: string[] = []): Record<string, string> {
	const modules: Record<string, string> = {};
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			Object.assign(modules, library(path.join(dir, entry.name), [...prefix, entry.name]));
		} else {
			modules[[...prefix, entry.name.slice(0, -4)].join('.')] = fs.readFileSync(path.join(dir, entry.name), 'utf8');
		}
	}
	return modules;
}

async function time(fn: () => Promise<unknown>): Promise<number> {
	const start = performance.now();
	await fn();
	return performance.now() - start;
}

async function best(runs: number, fn: () => Promise<unknown>): Promise<number> {
	let fastest = Infinity;
	for (let i = 0; i < runs; i++) {
		fastest = Math.min(fastest, await time(fn));
	}
	return fastest;
}

const bytes = fs.readFileSync(wasmFile);
const compileStart = performance.now();
const wasm = await WebAssembly.compile(bytes);
const compile = performance.now() - compileStart;
const main = fs.readFileSync(path.join(root, 'bench', 'apps', 'lua', 'src', 'main.lua'), 'utf8');
const worker = createWorker({ wasm, modules: { ...library(path.join(root, 'lua')), main }, main: 'main' });
const env = { KV: { get: async () => 'hi' } };

async function request(url: string, init?: RequestInit): Promise<void> {
	const response = await worker.handlers.fetch(new Request(`https://bench.local${url}`, init), env, {});
	await response.arrayBuffer();
}

const first = await time(() => request('/'));
const echoBody = JSON.stringify({ name: 'bench', items: Array.from({ length: 100 }, (_, index) => index) });
const results = {
	'size KiB': bytes.length / 1024,
	'compile ms': compile,
	'first request ms': first,
	'fib(27) ms': await best(3, () => request('/fib/27')),
	'strings ms': await best(10, () => request('/strings')),
	'json µs': 1000 * await best(3, async () => {
		for (let i = 0; i < 2000; i++) {
			await request('/json/bench');
		}
	}) / 2000,
	'echo µs': 1000 * await best(3, async () => {
		for (let i = 0; i < 2000; i++) {
			await request('/echo', { method: 'POST', body: echoBody });
		}
	}) / 2000,
};
console.log(`${path.basename(wasmFile).padEnd(22)} ${Object.entries(results).map(([name, value]) => `${name} ${value.toFixed(1)}`).join('  ')}`);
