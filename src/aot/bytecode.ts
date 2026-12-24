// Reads the chunks string.dump makes in Lua 5.5 (lundump.c), for the ahead-of-time compiler to find numeric kernels.

export type Constant =
	| { type: 'nil'; }
	| { type: 'boolean'; value: boolean; }
	| { type: 'integer'; value: bigint; }
	| { type: 'float'; value: number; }
	/** long: not interned, as strings past 40 bytes aren't */
	| { type: 'string'; value: string; long: boolean; };

export interface Upvalue {
	instack: boolean;
	idx: number;
	kind: number;
}

export interface LocalVariable {
	name: string | undefined;
	startpc: number;
	endpc: number;
}

export interface Proto {
	numparams: number;
	flag: number;
	maxstacksize: number;
	code: Uint32Array;
	constants: Constant[];
	upvalues: Upvalue[];
	protos: Proto[];
	locals: LocalVariable[];
	linedefined: number;
}

// Tags of constants in the dump (lobject.h)
const VNIL = 0x00;
const VFALSE = 0x01;
const VTRUE = 0x11;
const VNUMINT = 0x03;
const VNUMFLT = 0x13;
const VSHRSTR = 0x04;
const VLNGSTR = 0x14;

const SIGNATURE = [0x1B, 0x4C, 0x75, 0x61];
const VERSION = 0x55;
const DATA = [0x19, 0x93, 0x0D, 0x0A, 0x1A, 0x0A];

class Reader {
	readonly #view: DataView;
	readonly #decoder = new TextDecoder();
	offset = 0;
	// strings already read, by the 1-based index later dumps refer to them with
	readonly strings: string[] = [];

	constructor(readonly bytes: Uint8Array) {
		this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	byte(): number {
		if (this.offset >= this.bytes.length) {
			throw new Error('truncated chunk');
		}
		return this.bytes[this.offset++] ?? 0;
	}

	varint(): bigint {
		let value = 0n;
		let byte: number;
		do {
			byte = this.byte();
			value = (value << 7n) | BigInt(byte & 0x7F);
		} while ((byte & 0x80) !== 0);
		return value;
	}

	int(): number {
		return Number(this.varint());
	}

	integer(): bigint {
		const value = this.varint();
		// zigzag: odd values are negative
		if ((value & 1n) === 1n) {
			return BigInt.asIntN(64, ~(value >> 1n));
		}
		return BigInt.asIntN(64, value >> 1n);
	}

	float(): number {
		const value = this.#view.getFloat64(this.offset, true);
		this.offset += 8;
		return value;
	}

	align(size: number): void {
		const padding = (size - (this.offset % size)) % size;
		this.offset += padding;
	}

	skip(count: number): void {
		this.offset += count;
	}

	expect(bytes: number[], what: string): void {
		for (const byte of bytes) {
			if (this.byte() !== byte) {
				throw new Error(`not a Lua 5.5 chunk (${what})`);
			}
		}
	}

	string(): string | undefined {
		const size = this.int();
		if (size === 0) {
			const index = this.int();
			if (index === 0) {
				return undefined;
			}
			const saved = this.strings[index - 1];
			if (saved === undefined) {
				throw new Error('invalid string index');
			}
			return saved;
		}
		// the size counts the terminating NUL, which the dump includes
		const text = this.#decoder.decode(this.bytes.subarray(this.offset, this.offset + size - 1));
		this.offset += size;
		this.strings.push(text);
		return text;
	}
}

function readConstants(reader: Reader): Constant[] {
	const count = reader.int();
	const constants: Constant[] = [];
	for (let i = 0; i < count; i++) {
		const tag = reader.byte();
		switch (tag) {
			case VNIL: {
				constants.push({ type: 'nil' });
				break;
			}
			case VFALSE:
			case VTRUE: {
				constants.push({ type: 'boolean', value: tag === VTRUE });
				break;
			}
			case VNUMINT: {
				constants.push({ type: 'integer', value: reader.integer() });
				break;
			}
			case VNUMFLT: {
				constants.push({ type: 'float', value: reader.float() });
				break;
			}
			case VSHRSTR:
			case VLNGSTR: {
				constants.push({ type: 'string', value: reader.string() ?? '', long: tag === VLNGSTR });
				break;
			}
			default: {
				throw new Error(`invalid constant tag ${tag}`);
			}
		}
	}
	return constants;
}

function readFunction(reader: Reader): Proto {
	const linedefined = reader.int();
	reader.int();
	const numparams = reader.byte();
	const flag = reader.byte();
	const maxstacksize = reader.byte();

	const sizecode = reader.int();
	reader.align(4);
	const code = new Uint32Array(sizecode);
	const view = new DataView(reader.bytes.buffer, reader.bytes.byteOffset + reader.offset, sizecode * 4);
	for (let i = 0; i < sizecode; i++) {
		code[i] = view.getUint32(i * 4, true);
	}
	reader.skip(sizecode * 4);

	const constants = readConstants(reader);

	const upvalues: Upvalue[] = [];
	const nupvalues = reader.int();
	for (let i = 0; i < nupvalues; i++) {
		upvalues.push({ instack: reader.byte() !== 0, idx: reader.byte(), kind: reader.byte() });
	}

	const protos: Proto[] = [];
	const nprotos = reader.int();
	for (let i = 0; i < nprotos; i++) {
		protos.push(readFunction(reader));
	}

	// source
	reader.string();

	// line information, then absolute line information as (pc, line) int pairs
	reader.skip(reader.int());
	const nabs = reader.int();
	if (nabs > 0) {
		reader.align(4);
		reader.skip(nabs * 8);
	}
	const locals: LocalVariable[] = [];
	const nlocals = reader.int();
	for (let i = 0; i < nlocals; i++) {
		locals.push({ name: reader.string(), startpc: reader.int(), endpc: reader.int() });
	}
	const nupnames = reader.int();
	for (let i = 0; i < (nupnames === 0 ? 0 : nupvalues); i++) {
		reader.string();
	}

	return { numparams, flag, maxstacksize, code, constants, upvalues, protos, locals, linedefined };
}

/** Parses a chunk string.dump made, returning its main function. */
export function readChunk(bytes: Uint8Array): Proto {
	const reader = new Reader(bytes);
	reader.expect(SIGNATURE, 'signature');
	reader.expect([VERSION, 0], 'version');
	reader.expect(DATA, 'data');
	// sizes and check values of int, Instruction, lua_Integer and lua_Number
	for (const size of [4, 4, 8, 8]) {
		if (reader.byte() !== size) {
			throw new Error('unsupported number sizes');
		}
		reader.skip(size);
	}
	// number of upvalues of the main function
	reader.byte();
	return readFunction(reader);
}
