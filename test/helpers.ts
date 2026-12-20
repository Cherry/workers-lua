import fs from 'node:fs';
import path from 'node:path';

import { createWorker } from '../src/runtime/index.js';

import type { LuaWorker } from '../src/runtime/index.js';

const root = path.resolve(import.meta.dirname, '..');

export const wasm = new WebAssembly.Module(fs.readFileSync(path.join(root, 'wasm', 'lua.wasm')));

function library(dir = path.join(root, 'lua'), prefix: string[] = []): Record<string, string> {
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

/** A Worker whose main module is the given Lua source, run in Node. */
export function luaWorker(main: string, modules: Record<string, string> = {}): LuaWorker {
	return createWorker({ wasm, modules: { ...library(), ...modules, main: { source: main, path: 'main.lua' } }, main: 'main' });
}

/** Runs a Lua fetch handler body for one GET request and returns the response text. */
export async function run(body: string, modules?: Record<string, string>): Promise<string> {
	const worker = luaWorker(`return { fetch = function(request, env, ctx)\n${body}\nend }`, modules);
	const response = await worker.handlers.fetch(new Request('http://localhost/'), {}, {});
	return response.text();
}

/** What a promise rejects with, failing the test when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (error) {
		return error as Error;
	}
	throw new Error('expected a rejection');
}
