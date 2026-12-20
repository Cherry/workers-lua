// Ahead-of-time compilation, which needs no C compiler: numeric functions become kernels in kernels.wasm, which links
// against lua.wasm when the Worker starts, and functions with loops are linked into a copy of lua.wasm.
import fs from 'node:fs';
import path from 'node:path';

import { AOT_SECTION, chunkHash } from '../runtime/aot.js';
import { compileBaseline } from './baseline.js';
import { readChunk } from './bytecode.js';
import { Module, compileKernels } from './compile.js';
import { LinkedRuntime } from './link.js';
import { encodeModule } from './wasm.js';

import type { AotManifest } from '../runtime/aot.js';
import type { Proto } from './bytecode.js';

export interface Kernel {
	module: string;
	/** where the function is defined in its source */
	line: number;
	/** the local variable it's assigned to, if any */
	name: string | undefined;
}

export interface AotOptions {
	/** lua.wasm or lua-core.wasm, the runtime the Worker runs */
	runtimeFile: string;
	/** which modules' functions with loops to compile */
	baseline: (name: string) => boolean;
}

export interface AotFiles {
	/** kernels.wasm, when there are kernels */
	kernelsFile: string | undefined;
	/** the runtime with compiled functions linked in, when there are any */
	runtimeFile: string | undefined;
	kernels: Kernel[];
}

// a compiler bug: report it rather than ship a module that fails to load
function validate(wasm: Uint8Array<ArrayBuffer>, what: string): void {
	if (WebAssembly.validate(wasm)) {
		return;
	}
	try {
		new WebAssembly.Module(wasm);
	} catch (error) {
		throw new Error(`${what} don't validate: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
}

function manifestData(manifest: AotManifest): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(manifest));
}

function compileAot(chunks: Map<string, Uint8Array>, options: AotOptions): { kernels?: Uint8Array<ArrayBuffer>; runtime?: Uint8Array<ArrayBuffer>; infos: Kernel[]; } {
	const protos = new Map<string, Proto>();
	for (const [name, chunk] of chunks) {
		protos.set(name, readChunk(chunk));
	}
	const entry = (manifest: AotManifest, name: string) => {
		const chunk = chunks.get(name);
		if (!chunk) {
			return;
		}
		manifest.modules[name] ??= { hash: chunkHash(chunk), kernels: [] };
		return manifest.modules[name];
	};

	const module = new Module();
	const table: number[] = [];
	const compiled = compileKernels(protos, module, table);
	let kernels: Uint8Array<ArrayBuffer> | undefined;
	if (table.length > 0) {
		const manifest: AotManifest = { modules: {} };
		for (const kernel of compiled.kernels) {
			entry(manifest, kernel.module)?.kernels.push([kernel.path, kernel.slot]);
		}
		kernels = encodeModule({ types: module.types, functions: module.functions, table, tags: [0, 0], custom: [{ name: AOT_SECTION, data: manifestData(manifest) }] });
		validate(kernels, 'compiled kernels');
	}

	const linked = new LinkedRuntime(fs.readFileSync(options.runtimeFile));
	const slots: number[] = [];
	const functions = compileBaseline(new Map([...protos].filter(([name]) => options.baseline(name))), linked, slots, compiled.protos);
	let runtime: Uint8Array<ArrayBuffer> | undefined;
	if (functions.length > 0) {
		const manifest: AotManifest = { modules: {} };
		for (const fn of functions) {
			const found = entry(manifest, fn.module);
			if (found) {
				(found.baseline ??= []).push([fn.path, linked.tableBase + fn.slot]);
			}
		}
		runtime = linked.encode(slots, [{ name: AOT_SECTION, data: manifestData(manifest) }]);
		validate(runtime, 'compiled functions');
	}
	return {
		kernels,
		runtime,
		infos: compiled.kernels.map(({ module: name, line, name: local }) => {
			return { module: name, line, name: local };
		}),
	};
}

// Writes the file, or removes a stale one when there's nothing to write
function writeOrRemove(file: string, data: Uint8Array | undefined): string | undefined {
	if (!data) {
		fs.rmSync(file, { force: true });
		return undefined;
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	if (!fs.existsSync(file) || !Buffer.from(data).equals(fs.readFileSync(file))) {
		fs.writeFileSync(file, data);
	}
	return file;
}

/**
 * Writes kernels.wasm and the runtime with compiled functions linked in (named as the runtime is) into outDir, each
 * only when there's something in it, removing stale ones. With compile false, writes neither.
 */
export function writeCompiled(chunks: Map<string, Uint8Array>, outDir: string, compile: boolean, options: AotOptions): AotFiles {
	const result = compile ? compileAot(chunks, options) : { infos: [] };
	// one built for the other runtime, which this build doesn't use
	for (const name of ['lua.wasm', 'lua-core.wasm']) {
		if (name !== path.basename(options.runtimeFile)) {
			fs.rmSync(path.join(outDir, name), { force: true });
		}
	}
	return {
		kernelsFile: writeOrRemove(path.join(outDir, 'kernels.wasm'), result.kernels),
		runtimeFile: writeOrRemove(path.join(outDir, path.basename(options.runtimeFile)), result.runtime),
		kernels: result.infos,
	};
}
