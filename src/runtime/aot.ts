// What the build compiled ahead of time (src/aot/) tells the runtime: which functions of which modules have kernels (in
// kernels.wasm) or compiled code (linked into lua.wasm), kept in a custom section of the module that holds them.

export const AOT_SECTION = 'workers-lua.aot';

export interface AotManifest {
	/**
	 * By module name: the hash of the bytecode they were compiled from, and for each kernel and compiled function its
	 * prototype path and function table slot (from where kernels.wasm's entries start, for kernels).
	 */
	modules: Record<string, { hash: string; kernels: [path: number[], slot: number][]; baseline?: [path: number[], slot: number][]; }>;
}

/** A hash of a module's bytecode: kernels only attach to the exact bytecode they were compiled from. */
export function chunkHash(bytes: Uint8Array): string {
	// two FNV-1a variants, for 64 bits
	let first = 0x81_1C_9D_C5;
	let second = 0x05_0C_5D_1F;
	for (const byte of bytes) {
		first = Math.imul(first ^ byte, 0x01_00_01_93);
		second = Math.imul(second ^ byte, 0x01_00_01_93) ^ (second >>> 15);
	}
	return `${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}-${bytes.length}`;
}

export function readManifest(module: WebAssembly.Module): AotManifest | undefined {
	const [section] = WebAssembly.Module.customSections(module, AOT_SECTION);
	if (!section) {
		return undefined;
	}
	return JSON.parse(new TextDecoder().decode(section)) as AotManifest;
}
