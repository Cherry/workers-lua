// A small WebAssembly binary encoder, for kernels.wasm: function bodies, and a module that imports lua.wasm's memory and
// function table and adds its kernels to the table.

export const I32 = 0x7F;
export const I64 = 0x7E;
export const F64 = 0x7C;
export type ValType = typeof I32 | typeof I64 | typeof F64;

export interface FuncType {
	params: ValType[];
	results: ValType[];
}

export function typeKey(type: FuncType): string {
	return `${type.params.join(',')}>${type.results.join(',')}`;
}

/** Appends unsigned and signed LEB128 numbers and raw bytes. */
export class Bytes {
	readonly data: number[] = [];

	byte(...values: number[]): this {
		this.data.push(...values);
		return this;
	}

	u32(value: number): this {
		let rest = value >>> 0;
		do {
			let byte = rest & 0x7F;
			rest >>>= 7;
			if (rest !== 0) {
				byte |= 0x80;
			}
			this.data.push(byte);
		} while (rest !== 0);
		return this;
	}

	s64(value: bigint): this {
		let rest = BigInt.asIntN(64, value);
		for (;;) {
			const byte = Number(rest & 0x7Fn);
			rest >>= 7n;
			const done = (rest === 0n && (byte & 0x40) === 0) || (rest === -1n && (byte & 0x40) !== 0);
			this.data.push(done ? byte : byte | 0x80);
			if (done) {
				return this;
			}
		}
	}

	s32(value: number): this {
		return this.s64(BigInt.asIntN(32, BigInt(value)));
	}

	f64(value: number): this {
		const buffer = new DataView(new ArrayBuffer(8));
		buffer.setFloat64(0, value, true);
		for (let i = 0; i < 8; i++) {
			this.data.push(buffer.getUint8(i));
		}
		return this;
	}

	bytes(values: Iterable<number>): this {
		for (const value of values) {
			this.data.push(value);
		}
		return this;
	}

	name(text: string): this {
		const encoded = new TextEncoder().encode(text);
		return this.u32(encoded.length).bytes(encoded);
	}
}

/** A function body: its locals by type and its instructions. */
export class FunctionBody extends Bytes {
	// a local.set held back, so a local.get of the same local right after can become a local.tee
	#pending: number | undefined;
	readonly locals: ValType[] = [];

	constructor(readonly paramCount: number) {
		super();
	}

	#flush(): void {
		const local = this.#pending;
		if (local !== undefined) {
			this.#pending = undefined;
			super.byte(0x21).u32(local);
		}
	}

	local(type: ValType): number {
		this.locals.push(type);
		return this.paramCount + this.locals.length - 1;
	}

	override byte(...values: number[]): this {
		this.#flush();
		return super.byte(...values);
	}

	set(local: number): this {
		this.#flush();
		this.#pending = local;
		return this;
	}

	get(local: number): this {
		if (this.#pending === local) {
			this.#pending = undefined;
			return super.byte(0x22).u32(local);
		}
		return this.byte(0x20).u32(local);
	}

	encode(): Bytes {
		this.#flush();
		const out = new Bytes();
		// runs of equal types, as the format declares them
		const runs: [number, ValType][] = [];
		for (const type of this.locals) {
			const last = runs.at(-1);
			if (last?.[1] === type) {
				last[0]++;
			} else {
				runs.push([1, type]);
			}
		}
		out.u32(runs.length);
		for (const [count, type] of runs) {
			out.u32(count).byte(type);
		}
		out.bytes(this.data).byte(0x0B);
		const body = new Bytes();
		return body.u32(out.data.length).bytes(out.data);
	}
}

/** What kernels.wasm imports from lua.wasm's instance, as module 'env'. */
export const IMPORTED_FUNCTIONS = ['fmod', 'pow'] as const;

export interface KernelModule {
	types: FuncType[];
	/** Its own functions, after the imported ones: their index in types, and their body. */
	functions: { type: number; body: FunctionBody; }[];
	/** Functions to put in lua.wasm's function table, from the imported base. */
	table: number[];
	/** Tags, by index in types. */
	tags: number[];
	custom: { name: string; data: Uint8Array; }[];
}

// V8 cuts every function's inlining budget when fewer than half of a module's functions are this small
const V8_SMALL_FUNCTION = 50;

function section(out: Bytes, id: number, payload: Bytes): void {
	out.byte(id).u32(payload.data.length).bytes(payload.data);
}

/**
 * Encodes kernels.wasm, which imports lua.wasm's memory, function table and helpers, and adds its kernels to the table
 * from the index it's given as env.base.
 */
export function encodeModule(module: KernelModule): Uint8Array<ArrayBuffer> {
	const bodies = module.functions.map(fn => fn.body.encode());
	const large = bodies.filter(body => body.data.length > V8_SMALL_FUNCTION).length;
	// empty functions to keep V8 inlining small kernels, as recursion like fib needs
	const fillers = Math.max(0, (2 * large) - bodies.length);
	const empty = module.types.findIndex(type => type.params.length === 0 && type.results.length === 0);
	if (fillers > 0 && empty === -1) {
		throw new Error('no type for filler functions');
	}

	const out = new Bytes().byte(0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00);
	const types = new Bytes().u32(module.types.length);
	for (const type of module.types) {
		types.byte(0x60).u32(type.params.length).bytes(type.params)
			.u32(type.results.length)
			.bytes(type.results);
	}
	section(out, 1, types);

	const imports = new Bytes().u32(3 + IMPORTED_FUNCTIONS.length);
	imports.name('env').name('memory').byte(0x02, 0x00)
		.u32(0);
	imports.name('env').name('table').byte(0x01, 0x70, 0x00)
		.u32(0);
	imports.name('env').name('base').byte(0x03, I32, 0x00);
	const binary = module.types.findIndex(type => typeKey(type) === typeKey({ params: [F64, F64], results: [F64] }));
	for (const name of IMPORTED_FUNCTIONS) {
		imports.name('env').name(name).byte(0x00)
			.u32(binary);
	}
	section(out, 2, imports);

	const functions = new Bytes().u32(module.functions.length + fillers);
	for (const fn of module.functions) {
		functions.u32(fn.type);
	}
	for (let i = 0; i < fillers; i++) {
		functions.u32(empty);
	}
	section(out, 3, functions);

	const tags = new Bytes().u32(module.tags.length);
	for (const type of module.tags) {
		tags.byte(0x00).u32(type);
	}
	section(out, 13, tags);

	// one active segment for table 0, at (global.get 0), the base
	const elements = new Bytes().u32(1).u32(0)
		.byte(0x23, 0x00, 0x0B)
		.u32(module.table.length);
	for (const index of module.table) {
		elements.u32(index);
	}
	section(out, 9, elements);

	const code = new Bytes().u32(module.functions.length + fillers);
	for (const body of bodies) {
		code.bytes(body.data);
	}
	for (let i = 0; i < fillers; i++) {
		code.byte(0x02, 0x00, 0x0B);
	}
	section(out, 10, code);

	for (const { name, data } of module.custom) {
		section(out, 0, new Bytes().name(name).bytes(data));
	}
	return Uint8Array.from(out.data);
}
