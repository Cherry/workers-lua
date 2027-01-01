// Links compiled functions (src/aot/baseline.ts) into a copy of lua.wasm. Their calls into the runtime become calls
// within one module, which V8 makes several times faster than calls to another instance and can inline.
import { Bytes, typeKey } from './wasm.js';

import type { BaselineModule } from './baseline.js';
import type { FuncType, FunctionBody } from './wasm.js';

// the runtime functions compiled code calls by a name of its own, rather than as wl_b_<name>
const RUNTIME_NAMES: Record<string, string> = { fmod: 'wl_aot_fmod', pow: 'wl_aot_pow' };

const SECTION = { custom: 0, type: 1, import: 2, function: 3, table: 4, export: 7, element: 9, code: 10 };
const CHANGED = new Set([SECTION.type, SECTION.function, SECTION.table, SECTION.element, SECTION.code]);

class Reader {
	offset = 0;

	constructor(readonly data: Uint8Array) {}

	get done(): boolean {
		return this.offset >= this.data.length;
	}

	byte(): number {
		const value = this.data[this.offset];
		if (value === undefined) {
			throw new Error('lua.wasm ends early');
		}
		this.offset++;
		return value;
	}

	u32(): number {
		let result = 0;
		for (let shift = 0; ; shift += 7) {
			const byte = this.byte();
			result += (byte & 0x7F) * (2 ** shift);
			if ((byte & 0x80) === 0) {
				return result;
			}
		}
	}

	s32(): number {
		let result = 0;
		for (let shift = 0; ; shift += 7) {
			const byte = this.byte();
			result |= (byte & 0x7F) << shift;
			if ((byte & 0x80) === 0) {
				return shift < 25 && (byte & 0x40) !== 0 ? result | (-1 << (shift + 7)) : result;
			}
		}
	}

	bytes(length: number): Uint8Array {
		const slice = this.data.subarray(this.offset, this.offset + length);
		this.offset += length;
		return slice;
	}

	name(): string {
		return new TextDecoder().decode(this.bytes(this.u32()));
	}

	limits(): { flags: number; min: number; max: number | undefined; } {
		const flags = this.byte();
		const min = this.u32();
		const max = (flags & 1) === 0 ? undefined : this.u32();
		return { flags, min, max };
	}
}

interface Section {
	id: number;
	payload: Uint8Array;
}

/** A vector section's entry count and the bytes of its entries. */
function entries(payload: Uint8Array): { count: number; rest: Uint8Array; } {
	const reader = new Reader(payload);
	const count = reader.u32();
	return { count, rest: payload.subarray(reader.offset) };
}

function section(out: Bytes, id: number, payload: Bytes): void {
	out.byte(id).u32(payload.data.length).bytes(payload.data);
}

/** lua.wasm, read far enough to add functions to it, their types, and their entries in its function table. */
export class LinkedRuntime implements BaselineModule {
	readonly #sections: Section[] = [];
	readonly #types: string[] = [];
	readonly #added: FuncType[] = [];
	readonly #exports = new Map<string, number>();
	readonly #constants = new Map<string, number>();
	readonly #functions: { type: number; body: FunctionBody; }[] = [];
	#functionCount = 0;
	#importCount = 0;
	/** The function table's first slot past lua.wasm's own entries, where the added functions go. */
	readonly tableBase: number;

	constructor(wasm: Uint8Array) {
		const reader = new Reader(wasm);
		reader.bytes(8);
		let tableBase: number | undefined;
		while (!reader.done) {
			const id = reader.byte();
			const payload = reader.bytes(reader.u32());
			this.#sections.push({ id, payload });
			const body = new Reader(payload);
			if (id === SECTION.type) {
				for (let count = body.u32(); count > 0; count--) {
					if (body.byte() !== 0x60) {
						throw new Error('lua.wasm has a type other than a function type');
					}
					const params = [...body.bytes(body.u32())];
					const results = [...body.bytes(body.u32())];
					this.#types.push(`${params.join(',')}>${results.join(',')}`);
				}
			} else if (id === SECTION.import) {
				for (let count = body.u32(); count > 0; count--) {
					body.name();
					body.name();
					this.#readImport(body);
				}
			} else if (id === SECTION.function) {
				this.#functionCount += body.u32();
			} else if (id === SECTION.table) {
				body.u32();
				body.byte();
				tableBase = body.limits().min;
			} else if (id === SECTION.export) {
				for (let count = body.u32(); count > 0; count--) {
					const name = body.name();
					const kind = body.byte();
					const index = body.u32();
					if (kind === 0) {
						this.#exports.set(name, index);
					}
				}
			}
		}
		if (tableBase === undefined || !this.#sections.some(({ id }) => id === SECTION.element)) {
			throw new Error('lua.wasm has no function table of its own');
		}
		this.tableBase = tableBase;
	}

	#readImport(body: Reader): void {
		const kind = body.byte();
		if (kind === 0) {
			body.u32();
			this.#functionCount++;
			this.#importCount++;
		} else if (kind === 1) {
			throw new Error('lua.wasm imports a table, where compiled functions expect its own');
		} else if (kind === 2) {
			body.limits();
		} else if (kind === 3) {
			body.bytes(2);
		} else {
			body.byte();
			body.u32();
		}
	}


	#encodeSection(id: number, payload: Uint8Array, table: number[]): Bytes {
		const out = new Bytes();
		if (!CHANGED.has(id)) {
			return out.bytes(payload);
		}
		const { count, rest } = entries(payload);
		if (id === SECTION.type) {
			out.u32(count + this.#added.length).bytes(rest);
			for (const type of this.#added) {
				out.byte(0x60).u32(type.params.length).bytes(type.params)
					.u32(type.results.length)
					.bytes(type.results);
			}
		} else if (id === SECTION.function) {
			out.u32(count + this.#functions.length).bytes(rest);
			for (const fn of this.#functions) {
				out.u32(fn.type);
			}
		} else if (id === SECTION.table) {
			// the first table grows by the added entries; the others stay as they were
			const reader = new Reader(rest);
			const type = reader.byte();
			const { flags, min, max } = reader.limits();
			out.u32(count).byte(type, flags).u32(min + table.length);
			if (max !== undefined) {
				out.u32(Math.max(max, min + table.length));
			}
			out.bytes(rest.subarray(reader.offset));
		} else if (id === SECTION.element) {
			// one more active segment for table 0, from tableBase
			out.u32(count + 1).bytes(rest)
				.u32(0)
				.byte(0x41)
				.s32(this.tableBase)
				.byte(0x0B)
				.u32(table.length);
			for (const index of table) {
				out.u32(index);
			}
		} else {
			out.u32(count + this.#functions.length).bytes(rest);
			for (const fn of this.#functions) {
				out.bytes(fn.body.encode().data);
			}
		}
		return out;
	}

	// What an exported function that only returns an i32 constant returns
	#readConstant(name: string): number {
		const code = this.#sections.find(({ id }) => id === SECTION.code);
		const index = this.#exports.get(name);
		if (!code || index === undefined) {
			throw new Error(`lua.wasm doesn't export ${name}`);
		}
		const reader = new Reader(code.payload);
		reader.u32();
		for (let skip = index - this.#importCount; skip > 0; skip--) {
			reader.bytes(reader.u32());
		}
		const body = new Reader(reader.bytes(reader.u32()));
		const [locals, op, value, end] = [body.u32(), body.byte(), body.s32(), body.byte()];
		if (locals !== 0 || op !== 0x41 || end !== 0x0B) {
			throw new Error(`${name} returns more than a constant`);
		}
		return value;
	}

	typeIndex(type: FuncType): number {
		const key = typeKey(type);
		const index = this.#types.indexOf(key);
		if (index !== -1) {
			return index;
		}
		this.#types.push(key);
		this.#added.push(type);
		return this.#types.length - 1;
	}

	add(type: FuncType, body: FunctionBody): number {
		this.#functions.push({ type: this.typeIndex(type), body });
		return this.#functionCount + this.#functions.length - 1;
	}

	imported(name: string): number {
		const exported = RUNTIME_NAMES[name] ?? `wl_b_${name}`;
		const index = this.#exports.get(exported);
		if (index === undefined) {
			throw new Error(`lua.wasm doesn't export ${exported}`);
		}
		return index;
	}

	constant(name: string): number {
		const known = this.#constants.get(name) ?? this.#readConstant(`wl_b_${name}`);
		this.#constants.set(name, known);
		return known;
	}

	/** lua.wasm with the added functions, those in 'table' put in the function table from tableBase, and custom sections. */
	encode(table: number[], custom: { name: string; data: Uint8Array; }[]): Uint8Array<ArrayBuffer> {
		const out = new Bytes().byte(0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00);
		for (const { id, payload } of this.#sections) {
			section(out, id, this.#encodeSection(id, payload, table));
		}
		for (const { name, data } of custom) {
			section(out, SECTION.custom, new Bytes().name(name).bytes(data));
		}
		return Uint8Array.from(out.data);
	}
}
