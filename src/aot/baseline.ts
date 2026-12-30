// Compiles Lua functions to wasm that works on the same Lua stack as the interpreter (csrc/baseline.c runs it). Each
// instruction's common case is compiled inline or to a call into lua.wasm. For anything else, compiled code returns the
// instruction's index, and the interpreter runs the function on from there.
//
// Every write to a register goes to the Lua stack, so the interpreter, the collector and error handling can take over
// anywhere. Wasm locals only cache registers, with what's known of their types, to save loading and checking them.
import { functionName, protoNodes } from './analyze.js';
import { basicBlocks, structure } from './cfg.js';
import { OP, decode, writes } from './opcodes.js';
import {
	F64,
	FunctionBody,
	I32,
	I64,
} from './wasm.js';

import type { Proto } from './bytecode.js';
import type { Block, Structure } from './cfg.js';
import type { Instruction } from './opcodes.js';
import type { FuncType, ValType } from './wasm.js';

/** What compiling needs of the module the functions go in. */
export interface BaselineModule {
	add: (type: FuncType, body: FunctionBody) => number;
	imported: (name: string) => number;
	typeIndex: (type: FuncType) => number;
}

export interface BaselineInfo {
	module: string;
	path: number[];
	line: number;
	name: string | undefined;
	/** index in the function table, from where kernels.wasm's entries start */
	slot: number;
}

// Sets of types a register may hold
const NIL = 0x01;
const FALSE = 0x02;
const TRUE = 0x04;
const INT = 0x08;
const FLOAT = 0x10;
const SHORT = 0x20;
const LONG = 0x40;
const TABLE = 0x80;
const OTHER = 0x1_00;
const ANY = 0x1_FF;
const FALSY = NIL | FALSE;
const NUMBER = INT | FLOAT;
const OBJECT = SHORT | LONG | TABLE | OTHER;
// types whose value is all in the tag
const TAG_ONLY = NIL | FALSE | TRUE;

// The tag of each type but OTHER, with the collectable bit where the value is an object (lobject.h)
const TAGS = new Map([[NIL, 0x00], [FALSE, 0x01], [TRUE, 0x11], [INT, 0x03], [FLOAT, 0x13], [SHORT, 0x44], [LONG, 0x54], [TABLE, 0x45]]);
const TAG_LUA_FUNCTION = 0x46;
const COLLECTABLE = 0x40;
const BLACK = 0x20;

// layouts csrc/baseline.c checks
const SLOT = 16;
const TAG = 8;
const L_TOP = 8;
const L_CI = 16;
const L_STACK_LAST = 20;
const L_HOOKMASK = 116;
const L_DEPTH = 120;
const CI_TOP = 4;
const CI_PREVIOUS = 8;
const CI_NEXT = 12;
const CI_SAVEDPC = 16;
const CI_TRAP = 20;
const CI_STATUS = 32;
const CL_P = 12;
const CL_UPVALS = 16;
const P_NUMPARAMS = 6;
const P_MAXSTACKSIZE = 8;
const P_K = 48;
const P_CODE = 52;
const P_DIRECT = 92;
const UPVAL_V = 8;
const MARKED = 5;
const TS_SHRLEN = 7;
const TS_LNGLEN = 12;
const TS_HASH = 8;
const T_FLAGS = 6;
// ltm.h's maskflags
const METHOD_FLAGS = 0x3F;
const T_LSIZENODE = 7;
const T_ASIZE = 8;
const T_ARRAY = 12;
const T_NODE = 16;
const T_METATABLE = 20;
// Node: the value as a TValue, then the key's tag, the offset to the next node in the chain, and the key
const NODE_SIZE = 24;
const NODE_KEY_TAG = 9;
const NODE_NEXT = 12;
const NODE_KEY = 16;

const WASM = {
	unreachable: 0x00,
	block: 0x02,
	loop: 0x03,
	if: 0x04,
	else: 0x05,
	end: 0x0B,
	br: 0x0C,
	brIf: 0x0D,
	return: 0x0F,
	call: 0x10,
	callIndirect: 0x11,
	drop: 0x1A,
	select: 0x1B,
	i32Load: 0x28,
	i64Load: 0x29,
	f64Load: 0x2B,
	i32Load8S: 0x2C,
	i32Load8U: 0x2D,
	i32Store: 0x36,
	i64Store: 0x37,
	f64Store: 0x39,
	i32Store8: 0x3A,
	i32Const: 0x41,
	i64Const: 0x42,
	f64Const: 0x44,
	i32Eqz: 0x45,
	i32Eq: 0x46,
	i32Ne: 0x47,
	i32LtS: 0x48,
	i32LtU: 0x49,
	i64Eqz: 0x50,
	i64Eq: 0x51,
	i64Ne: 0x52,
	i64LtS: 0x53,
	i64LtU: 0x54,
	i64GtS: 0x55,
	i64LeS: 0x57,
	i64GeS: 0x59,
	f64Eq: 0x61,
	f64Lt: 0x63,
	f64Gt: 0x64,
	f64Le: 0x65,
	f64Ge: 0x66,
	i32Add: 0x6A,
	i32Sub: 0x6B,
	i32Mul: 0x6C,
	i32And: 0x71,
	i32Or: 0x72,
	i32Xor: 0x73,
	i32Shl: 0x74,
	i32ShrU: 0x76,
	i64Add: 0x7C,
	i64Sub: 0x7D,
	i64Mul: 0x7E,
	i64DivS: 0x7F,
	i64DivU: 0x80,
	i64RemS: 0x81,
	i64And: 0x83,
	i64Or: 0x84,
	i64Xor: 0x85,
	i64Shl: 0x86,
	i64ShrS: 0x87,
	i64ShrU: 0x88,
	f64Neg: 0x9A,
	f64Floor: 0x9C,
	f64Add: 0xA0,
	f64Sub: 0xA1,
	f64Mul: 0xA2,
	f64Div: 0xA3,
	i32WrapI64: 0xA7,
	i64ExtendI32S: 0xAC,
	i64ExtendI32U: 0xAD,
	f64ConvertI64S: 0xB9,
	i64ReinterpretF64: 0xBD,
	f64ReinterpretI64: 0xBF,
} as const;

const VOID = 0x40;

// csrc/baseline.c's BASE_RETURNED
const RETURNED = -3;

// the function's parameters, and the locals every compiled function has
const STATE = 0;
const CI = 1;
const PC = 2;
const BASE = 3;
const CONSTANTS = 4;
const CODE = 5;
const CL = 6;
// scratch locals, each only used within an instruction
const POINTER = 7;
const AUX = 8;
const ARRAY = 9;
const NODE = 9;
const NEXT = 10;
const SCRATCH_TAG = 11;
const INT_X = 12;
const INT_Y = 13;
const INT_Z = 14;
const FLOAT_X = 15;
const FLOAT_Y = 16;
const FIXED_LOCALS: ValType[] = [I32, I32, I32, I32, I32, I32, I32, I32, I32, I64, I64, I64, F64, F64];

// csrc/baseline.c's MAXDEPTH
const MAX_DEPTH = 160;

const COMPILED_TYPE: FuncType = { params: [I32, I32, I32], results: [I32] };

// past this many instructions a function stays interpreted, as V8 takes long to compile a huge function
const MAX_CODE = 6000;

// past this many instructions a function without a loop does, too: it's likelier a handler that runs once a request than
// something called often, and compiled code is several times its bytecode's size
const MAX_STRAIGHT_CODE = 64;

/** What's known of a register at a point in the code. */
interface Known {
	/** the types it may hold */
	mask: number;
	/** whether its locals hold it: an f64 for a float, else an i64, with an i32 tag when the mask has more than one */
	cached: boolean;
	/** the integer it holds */
	constant?: bigint;
}

type State = Known[];

const UNKNOWN: Known = { mask: ANY, cached: false };

/** A TValue in memory, at an offset from a local holding an address. */
interface Ref {
	local: number;
	offset: number;
}

type Source = Ref | { register: number; };

type Operand = { register: number; } | { int?: bigint; float: number; };

interface Edge {
	to: number;
	state: State;
	/** what to do on the way there, from 'state' */
	action?: () => void;
	/** the fields found by then, for a block that's only entered this way */
	nodes: Map<string, number>;
}

type Exit =
	| { kind: 'none'; }
	| { kind: 'jump'; edge: Edge; }
	/** a branch on the i32 left on the stack */
	| { kind: 'branch'; taken: Edge; fall: Edge; };

type Context = { kind: 'if'; block?: undefined; } | { kind: 'loop' | 'block'; block: number; };

type IntOp = 'add' | 'sub' | 'mul' | 'mod' | 'idiv' | 'band' | 'bor' | 'bxor' | 'shl' | 'shr';
type FloatOp = 'add' | 'sub' | 'mul' | 'mod' | 'idiv' | 'div' | 'pow';

interface Arith {
	int?: IntOp;
	float?: FloatOp;
}

const ARITH: Record<number, Arith> = {
	[OP.ADD]: { int: 'add', float: 'add' },
	[OP.SUB]: { int: 'sub', float: 'sub' },
	[OP.MUL]: { int: 'mul', float: 'mul' },
	[OP.MOD]: { int: 'mod', float: 'mod' },
	[OP.IDIV]: { int: 'idiv', float: 'idiv' },
	[OP.DIV]: { float: 'div' },
	[OP.POW]: { float: 'pow' },
	[OP.BAND]: { int: 'band' },
	[OP.BOR]: { int: 'bor' },
	[OP.BXOR]: { int: 'bxor' },
	[OP.SHL]: { int: 'shl' },
	[OP.SHR]: { int: 'shr' },
};

const ARITH_K: Record<number, number> = {
	[OP.ADDK]: OP.ADD,
	[OP.SUBK]: OP.SUB,
	[OP.MULK]: OP.MUL,
	[OP.MODK]: OP.MOD,
	[OP.POWK]: OP.POW,
	[OP.DIVK]: OP.DIV,
	[OP.IDIVK]: OP.IDIV,
	[OP.BANDK]: OP.BAND,
	[OP.BORK]: OP.BOR,
	[OP.BXORK]: OP.BXOR,
};

// The instructions that leave every table's nodes where they are, unless a slow case runs other code
const KEEPS_NODES = new Set<number>([
	OP.MOVE,
	OP.LOADI,
	OP.LOADF,
	OP.LOADK,
	OP.LOADKX,
	OP.LOADFALSE,
	OP.LOADTRUE,
	OP.LOADNIL,
	OP.GETUPVAL,
	OP.SETUPVAL,
	OP.GETTABUP,
	OP.GETTABLE,
	OP.GETI,
	OP.GETFIELD,
	OP.SETTABUP,
	OP.SETTABLE,
	OP.SETI,
	OP.SETFIELD,
	OP.NOT,
	OP.LEN,
	OP.ADDI,
	OP.SHLI,
	OP.SHRI,
	OP.UNM,
	OP.BNOT,
	...Object.keys(ARITH).map(Number),
	...Object.keys(ARITH_K).map(Number),
]);

const INT_WASM: Partial<Record<IntOp, number>> = { add: WASM.i64Add, sub: WASM.i64Sub, mul: WASM.i64Mul, band: WASM.i64And, bor: WASM.i64Or, bxor: WASM.i64Xor };
const FLOAT_WASM: Partial<Record<FloatOp, number>> = { add: WASM.f64Add, sub: WASM.f64Sub, mul: WASM.f64Mul, div: WASM.f64Div };

const COMPARES: Record<number, [int: number, float: number]> = {
	[OP.EQ]: [WASM.i64Eq, WASM.f64Eq],
	[OP.LT]: [WASM.i64LtS, WASM.f64Lt],
	[OP.LE]: [WASM.i64LeS, WASM.f64Le],
	[OP.EQI]: [WASM.i64Eq, WASM.f64Eq],
	[OP.LTI]: [WASM.i64LtS, WASM.f64Lt],
	[OP.LEI]: [WASM.i64LeS, WASM.f64Le],
	[OP.GTI]: [WASM.i64GtS, WASM.f64Gt],
	[OP.GEI]: [WASM.i64GeS, WASM.f64Ge],
};

// The wasm alignment (as a power of 2) of each load and store wider than a byte
const ALIGN: Record<number, number> = { [WASM.i32Load]: 2, [WASM.i32Store]: 2, [WASM.i64Load]: 3, [WASM.i64Store]: 3, [WASM.f64Load]: 3, [WASM.f64Store]: 3 };

/** The low 5 bits of the tags a mask allows, as a set of bits, for testing a tag with one shift. */
function tagBits(mask: number): number {
	let listed = 0;
	let allowed = 0;
	for (const [type, tag] of TAGS) {
		const bit = 1 << (tag & 31);
		listed |= bit;
		if ((mask & type) !== 0) {
			allowed |= bit;
		}
	}
	return (mask & OTHER) === 0 ? allowed : allowed | ~listed;
}

interface Reads {
	/** registers an instruction checks or computes with, which are worth having in locals */
	values: number[];
	/** a run of registers it leaves to a helper, from one on */
	run?: [from: number, count: number];
}

function reads(code: Uint32Array, pc: number): Reads {
	const i = decode(code[pc] ?? 0);
	const value = i.k ? [] : [i.c];
	switch (i.op) {
		case OP.MOVE:
		case OP.GETI:
		case OP.GETFIELD:
		case OP.SELF:
		case OP.ADDI:
		case OP.SHLI:
		case OP.SHRI:
		case OP.UNM:
		case OP.BNOT:
		case OP.NOT:
		case OP.LEN:
		case OP.TESTSET: {
			return { values: [i.b] };
		}
		case OP.GETTABLE: {
			return { values: [i.b, i.c] };
		}
		case OP.SETUPVAL:
		case OP.EQK:
		case OP.EQI:
		case OP.LTI:
		case OP.LEI:
		case OP.GTI:
		case OP.GEI:
		case OP.TEST: {
			return { values: [i.a] };
		}
		case OP.SETTABUP: {
			return { values: value };
		}
		case OP.SETTABLE: {
			return { values: [i.a, i.b, ...value] };
		}
		case OP.SETI:
		case OP.SETFIELD: {
			return { values: [i.a, ...value] };
		}
		case OP.EQ:
		case OP.LT:
		case OP.LE: {
			return { values: [i.a, i.b] };
		}
		case OP.FORPREP:
		case OP.FORLOOP: {
			return { values: [i.a, i.a + 1, i.a + 2] };
		}
		case OP.TFORLOOP: {
			return { values: [i.a + 3] };
		}
		case OP.CONCAT: {
			return { values: [], run: [i.a, i.b] };
		}
		case OP.CALL:
		case OP.TAILCALL: {
			return { values: [], run: [i.a, i.b === 0 ? Infinity : i.b] };
		}
		case OP.RETURN: {
			return { values: [], run: [i.a, i.b === 0 ? Infinity : i.b - 1] };
		}
		case OP.RETURN1:
		case OP.TBC: {
			return { values: [], run: [i.a, 1] };
		}
		case OP.SETLIST: {
			const count = ((code[pc] ?? 0) >>> 16) & 0x3F;
			return { values: [], run: [i.a, count === 0 ? Infinity : count + 1] };
		}
		case OP.TFORPREP:
		case OP.TFORCALL: {
			return { values: [], run: [i.a, 4] };
		}
		default: {
			if (ARITH[i.op]) {
				return { values: [i.b, i.c] };
			}
			return { values: ARITH_K[i.op] === undefined ? [] : [i.b] };
		}
	}
}

function targets({ term }: Block): number[] {
	switch (term.kind) {
		case 'goto': {
			return [term.to];
		}
		case 'test': {
			return [term.taken, term.fall];
		}
		case 'forprep': {
			return [term.enter, term.skip];
		}
		case 'forloop':
		case 'tforloop': {
			return [term.again, term.exit];
		}
		default: {
			return [];
		}
	}
}

interface Loop {
	blocks: Set<number>;
	/** the headers of the loops directly in it */
	inner: number[];
}

/** Each loop by its header, and the headers of the outermost ones. */
function findLoops(successors: Map<number, number[]>, shape: Structure): { loops: Map<number, Loop>; outer: number[]; } {
	const position = (block: number) => shape.rpo.get(block) ?? -1;
	const predecessors = new Map<number, number[]>(shape.order.map(block => [block, []]));
	for (const from of shape.order) {
		for (const to of successors.get(from) ?? []) {
			predecessors.get(to)?.push(from);
		}
	}
	const loops = new Map<number, Loop>();
	for (const header of shape.loopHeaders) {
		const blocks = new Set([header]);
		const pending = (predecessors.get(header) ?? []).filter(from => position(from) >= position(header));
		while (pending.length > 0) {
			const block = pending.pop() ?? header;
			if (blocks.has(block)) {
				continue;
			}

			blocks.add(block);
			pending.push(...(predecessors.get(block) ?? []));
		}
		loops.set(header, { blocks, inner: [] });
	}
	const outer: number[] = [];
	for (const header of loops.keys()) {
		// the smallest other loop it's in
		let parent: Loop | undefined;
		for (const [other, loop] of loops) {
			if (other !== header && loop.blocks.has(header) && (!parent || loop.blocks.size < parent.blocks.size)) {
				parent = loop;
			}
		}
		if (parent) {
			parent.inner.push(header);
		} else {
			outer.push(header);
		}
	}
	return { loops, outer };
}

class FunctionCompiler {
	readonly #code: Uint32Array;
	readonly #blocks: Block[];
	// a block of its own for where compiled code is entered
	readonly #entry: number;
	// registers closures capture, which other code can write, so locals can't cache them
	readonly #captured = new Set<number>();
	// the registers read later, at each block's start
	readonly #live = new Map<number, Set<number>>();
	// the registers each loop computes with, which are in locals from its header on
	readonly #wanted = new Map<number, Set<number>>();
	// each block's state at its start
	readonly #states = new Map<number, State>();
	// which of the closure's addresses the code uses
	readonly #uses = { constants: false, code: false, closure: false };
	#loops = new Map<number, Loop>();
	#outer: number[] = [];
	#shape: Structure | undefined;
	#body = new FunctionBody(3);
	#locals = new Map<string, number>();
	#state: State = [];
	// locals with the node of a field found before in the block, by its table's register and its key, or 0 after code ran
	// that may have moved it
	#nodes = new Map<string, number>();
	#inherited = new Map<number, Map<string, number>>();

	constructor(readonly proto: Proto, readonly module: BaselineModule) {
		this.#code = proto.code;
		this.#blocks = basicBlocks(proto.code);
		this.#entry = this.#blocks.length;
		this.#blocks.push({ id: this.#entry, start: 0, body: [], term: { kind: 'goto', to: 0 } });
		for (const child of proto.protos) {
			for (const upvalue of child.upvalues) {
				if (upvalue.instack) {
					this.#captured.add(upvalue.idx);
				}
			}
		}
		this.#findLive();
	}

	// ---- analysis of the bytecode

	#instructions({ body, term }: Block): number[] {
		return term.kind === 'goto' ? body : [...body, term.pc];
	}

	// Being wrong about which registers are live only costs speed, since the Lua stack always holds them all
	#findLive(): void {
		const size = this.proto.maxstacksize;
		let changed = true;
		while (changed) {
			changed = false;
			for (const block of this.#blocks.toReversed()) {
				const live = new Set(targets(block).flatMap(next => [...(this.#live.get(next) ?? [])]));
				for (const pc of this.#instructions(block).toReversed()) {
					const [first, last] = writes(this.#code, pc) ?? [0, -1];
					for (let register = first; register <= Math.min(last, size - 1); register++) {
						live.delete(register);
					}
					const { values, run } = reads(this.#code, pc);
					const [from, count] = run ?? [0, 0];
					for (const register of values) {
						live.add(register);
					}
					for (let register = from; register < Math.min(from + count, size); register++) {
						live.add(register);
					}
				}
				if (live.size === this.#live.get(block.id)?.size) {
					continue;
				}

				this.#live.set(block.id, live);
				changed = true;
			}
		}
	}

	#findWanted(): void {
		for (const [header, { blocks }] of this.#loops) {
			const wanted = new Set<number>();
			for (const id of blocks) {
				const block = this.#blocks[id];
				for (const pc of block ? this.#instructions(block) : []) {
					for (const register of reads(this.#code, pc).values) {
						wanted.add(register);
					}
				}
			}
			this.#wanted.set(header, wanted);
		}
	}

	// ---- emitting

	#op(...ops: number[]): this {
		this.#body.byte(...ops);
		return this;
	}

	#get(local: number): this {
		this.#body.get(local);
		return this;
	}

	#set(local: number): this {
		this.#body.set(local);
		return this;
	}

	#i32(value: number): this {
		this.#body.byte(WASM.i32Const).s32(value);
		return this;
	}

	#i64(value: bigint): this {
		this.#body.byte(WASM.i64Const).s64(value);
		return this;
	}

	#f64(value: number): this {
		this.#body.byte(WASM.f64Const).f64(value);
		return this;
	}

	// A load from, or store to, an offset from the address on the stack
	#memory(op: number, offset: number): this {
		this.#body.byte(op).u32(ALIGN[op] ?? 0).u32(offset);
		return this;
	}

	#br(depth: number): this {
		this.#body.byte(WASM.br).u32(depth);
		return this;
	}

	#brIf(depth: number): this {
		this.#body.byte(WASM.brIf).u32(depth);
		return this;
	}

	#call(name: string): this {
		this.#body.byte(WASM.call).u32(this.module.imported(name));
		return this;
	}

	// The start of a call to a helper that may raise an error or run other code: the state, the frame, and what the
	// interpreter would have in ci->u.l.savedpc
	#helper(next: number): this {
		this.#uses.code = true;
		return this.#get(STATE).#get(CI).#get(CODE)
			.#i32(next * 4)
			.#op(WASM.i32Add);
	}

	#address(ref: Ref): this {
		this.#get(ref.local);
		if (ref.offset !== 0) {
			this.#i32(ref.offset).#op(WASM.i32Add);
		}
		return this;
	}

	#slot(register: number): Ref {
		return { local: BASE, offset: register * SLOT };
	}

	#constant(index: number): Ref {
		this.#uses.constants = true;
		return { local: CONSTANTS, offset: index * SLOT };
	}

	// Gives the function to the interpreter, from the instruction at pc
	#bail(pc: number): this {
		return this.#i32(pc).#op(WASM.return);
	}

	// The same when the i32 on the stack isn't zero
	#bailIf(pc: number): this {
		return this.#op(WASM.if, VOID).#bail(pc).#op(WASM.end);
	}

	#reloadBase(): this {
		return this.#get(CI).#memory(WASM.i32Load, 0).#i32(SLOT)
			.#op(WASM.i32Add)
			.#set(BASE);
	}

	// After a helper that ran other code: the stack may have moved, and debug.sethook and debug.setlocal ask for the
	// interpreter
	#afterCode(next: number): this {
		for (const local of this.#nodes.values()) {
			this.#i32(0).#set(local);
		}
		return this.#reloadBase().#get(CI).#memory(WASM.i32Load, CI_TRAP)
			.#bailIf(next);
	}

	// ---- registers

	#known(register: number): Known {
		return this.#state[register] ?? UNKNOWN;
	}

	#local(register: number, type: ValType): number {
		return this.#namedLocal(`${register}:${type}`, type);
	}

	#namedLocal(key: string, type: ValType): number {
		let local = this.#locals.get(key);
		if (local === undefined) {
			local = this.#body.local(type);
			this.#locals.set(key, local);
		}
		return local;
	}

	#know(register: number, mask: number, cached: boolean, constant?: bigint): void {
		this.#state[register] = { mask, cached: cached && !this.#captured.has(register), constant };
	}

	// Registers from 'first' up are free, or hold what a call left there
	#forgetFrom(first: number): void {
		for (let register = first; register < this.proto.maxstacksize; register++) {
			this.#state[register] = UNKNOWN;
		}
	}

	// Other code ran, if only a finalizer, and may have written the registers closures capture
	#forgetCaptured(): void {
		for (const register of this.#captured) {
			this.#state[register] = UNKNOWN;
		}
	}

	// Loads a register's locals from the Lua stack, as they are for a mask
	#load(register: number, mask: number): void {
		const { local, offset } = this.#slot(register);
		if (mask === FLOAT) {
			this.#get(local).#memory(WASM.f64Load, offset).#set(this.#local(register, F64));
			return;
		}
		if (!TAGS.has(mask)) {
			this.#get(local).#memory(WASM.i32Load8U, offset + TAG).#set(this.#local(register, I32));
		}
		if ((mask & ~TAG_ONLY) !== 0) {
			this.#get(local).#memory(WASM.i64Load, offset).#set(this.#local(register, I64));
		}
	}

	/** Has a register in locals from here on, so only outside wasm's ifs and blocks. */
	#cache(register: number): void {
		const { mask, cached, constant } = this.#known(register);
		if (!cached && !this.#captured.has(register)) {
			this.#load(register, mask);
			this.#know(register, mask, true, constant);
		}
	}

	#mask(source: Source): number {
		return 'register' in source ? this.#known(source.register).mask : ANY;
	}

	// The register's place in memory, unless locals hold it
	#uncached(source: Source): Ref | undefined {
		if (!('register' in source)) {
			return source;
		}
		return this.#known(source.register).cached ? undefined : this.#slot(source.register);
	}

	#pushTag(source: Source): this {
		const tag = TAGS.get(this.#mask(source));
		if (tag !== undefined) {
			return this.#i32(tag);
		}
		const ref = this.#uncached(source);
		if (ref) {
			return this.#get(ref.local).#memory(WASM.i32Load8U, ref.offset + TAG);
		}
		return this.#get(this.#local((source as { register: number; }).register, I32));
	}

	// The value's 8 bytes: an integer, or whatever else it holds
	#pushBits(source: Source): this {
		const ref = this.#uncached(source);
		if (ref) {
			return this.#get(ref.local).#memory(WASM.i64Load, ref.offset);
		}
		const { register } = source as { register: number; };
		if (this.#known(register).mask === FLOAT) {
			return this.#get(this.#local(register, F64)).#op(WASM.i64ReinterpretF64);
		}
		return this.#get(this.#local(register, I64));
	}

	// The value of a register whose tag says it's a float
	#pushFloat(register: number): this {
		const { mask, cached } = this.#known(register);
		if (!cached) {
			return this.#get(BASE).#memory(WASM.f64Load, register * SLOT);
		}
		if (mask === FLOAT) {
			return this.#get(this.#local(register, F64));
		}
		return this.#get(this.#local(register, I64)).#op(WASM.f64ReinterpretI64);
	}

	#pushPointer(source: Source): this {
		const ref = this.#uncached(source);
		if (ref) {
			return this.#get(ref.local).#memory(WASM.i32Load, ref.offset);
		}
		return this.#pushBits(source).#op(WASM.i32WrapI64);
	}

	#pushAddress(source: Source): this {
		return this.#address('register' in source ? this.#slot(source.register) : source);
	}

	// Leaves whether a value is of one type
	#isType(source: Source, type: number): this {
		return this.#pushTag(source).#i32(TAGS.get(type) ?? 0).#op(WASM.i32Eq);
	}

	// Narrows what's known of a register, where the code goes on only when it holds one of 'mask'
	#refine(register: number, mask: number): void {
		const known = this.#known(register);
		const narrowed = known.mask & mask;
		if (narrowed === 0 || narrowed === known.mask) {
			return;
		}
		if (known.cached && narrowed === FLOAT) {
			this.#get(this.#local(register, I64)).#op(WASM.f64ReinterpretI64).#set(this.#local(register, F64));
		}
		this.#know(register, narrowed, known.cached, known.constant);
	}

	#storeTag(register: number, tag: number): void {
		this.#get(BASE).#i32(tag).#memory(WASM.i32Store8, (register * SLOT) + TAG);
	}

	/**
	 * Writes the number 'push' leaves to a register, without saying it's known. 'final' is all the register may hold
	 * after the instruction, when its other paths write other types.
	 */
	#writeNumber(register: number, type: typeof INT | typeof FLOAT, push: () => void, final: number = type): void {
		const captured = this.#captured.has(register);
		const [store, wasmType, scratch] = type === INT ? [WASM.i64Store, I64, INT_Z] as const : [WASM.f64Store, F64, FLOAT_Y] as const;
		let value: number = scratch;
		if (!captured && (type === INT || final === FLOAT)) {
			value = this.#local(register, wasmType);
		}
		push();
		this.#set(value).#get(BASE).#get(value)
			.#memory(store, register * SLOT);
		if (!captured && final !== type) {
			if (type === FLOAT) {
				this.#get(value).#op(WASM.i64ReinterpretF64).#set(this.#local(register, I64));
			}
			this.#i32(TAGS.get(type) ?? 0).#set(this.#local(register, I32));
		}
		if (this.#known(register).mask !== type) {
			this.#storeTag(register, TAGS.get(type) ?? 0);
		}
	}

	#setNumber(register: number, type: typeof INT | typeof FLOAT, push: () => void, constant?: bigint): void {
		this.#writeNumber(register, type, push);
		this.#know(register, type, true, constant);
	}

	#setTag(register: number, type: number): void {
		if (this.#known(register).mask !== type) {
			this.#storeTag(register, TAGS.get(type) ?? 0);
		}
		this.#know(register, type, true);
	}

	// Writes a value of any type from memory to a register, without saying it's known; its tag may be in a local already
	#writeAny(register: number, from: Ref, tag?: number): void {
		const captured = this.#captured.has(register);
		const [tagLocal, bits] = captured ? [SCRATCH_TAG, INT_Z] : [this.#local(register, I32), this.#local(register, I64)];
		if (tag === undefined) {
			this.#pushTag(from).#set(tagLocal);
		} else if (tag !== tagLocal) {
			this.#get(tag).#set(tagLocal);
		}
		this.#pushBits(from).#set(bits);
		this.#get(BASE).#get(bits).#memory(WASM.i64Store, register * SLOT);
		this.#get(BASE).#get(tagLocal).#memory(WASM.i32Store8, (register * SLOT) + TAG);
	}

	// Loads the locals of a register a helper wrote, on a path that joins one that wrote both
	#reload(register: number): void {
		if (!this.#captured.has(register)) {
			this.#load(register, ANY);
		}
	}

	#move(to: number, from: number): void {
		if (to === from) {
			return;
		}
		this.#cache(from);
		const { mask, constant } = this.#known(from);
		const source = { register: from };
		const captured = this.#captured.has(to);
		if (mask === FLOAT) {
			this.#writeNumber(to, FLOAT, () => this.#pushFloat(from));
			this.#know(to, FLOAT, true);
			return;
		}
		if ((mask & ~TAG_ONLY) !== 0) {
			const bits = captured ? INT_Z : this.#local(to, I64);
			this.#pushBits(source).#set(bits).#get(BASE)
				.#get(bits)
				.#memory(WASM.i64Store, to * SLOT);
		}
		if (!TAGS.has(mask)) {
			const tag = captured ? SCRATCH_TAG : this.#local(to, I32);
			this.#pushTag(source).#set(tag).#get(BASE)
				.#get(tag)
				.#memory(WASM.i32Store8, (to * SLOT) + TAG);
		} else if (this.#known(to).mask !== mask) {
			this.#storeTag(to, TAGS.get(mask) ?? 0);
		}
		this.#know(to, mask, true, constant);
	}

	// ---- states at the start of blocks

	// What a block can expect of a state it's entered with
	#entering(block: number, state: State): State {
		return Array.from({ length: this.proto.maxstacksize }, (_, register) => {
			if (!this.#live.get(block)?.has(register) || this.#captured.has(register)) {
				return UNKNOWN;
			}
			const known = state[register] ?? UNKNOWN;
			return { ...known, cached: known.cached || (this.#wanted.get(block)?.has(register) ?? false) };
		});
	}

	// Widens a block's state to allow another it's entered with, returning whether that changed it
	#merge(block: number, entering: State): boolean {
		const state = this.#states.get(block);
		if (!state) {
			this.#states.set(block, entering);
			return true;
		}
		let changed = false;
		for (const [register, known] of state.entries()) {
			const other = entering[register] ?? UNKNOWN;
			const merged = {
				mask: known.mask | other.mask,
				cached: known.cached && other.cached,
				constant: known.constant === other.constant ? known.constant : undefined,
			};
			if (merged.mask === known.mask && merged.cached === known.cached && merged.constant === known.constant) {
				continue;
			}

			state[register] = merged;
			changed = true;
		}
		return changed;
	}

	// Makes a register's locals hold what the block it goes to expects
	#convert(register: number, from: Known, to: Known): void {
		if (!to.cached) {
			return;
		}
		if (!from.cached) {
			this.#load(register, to.mask);
			return;
		}
		if (from.mask === to.mask || TAGS.has(to.mask)) {
			return;
		}
		if (from.mask === FLOAT) {
			this.#get(this.#local(register, F64)).#op(WASM.i64ReinterpretF64).#set(this.#local(register, I64));
		}
		const tag = TAGS.get(from.mask);
		if (tag !== undefined) {
			this.#i32(tag).#set(this.#local(register, I32));
		}
	}

	#startBody(): void {
		this.#body = new FunctionBody(3);
		this.#locals = new Map();
		for (const type of FIXED_LOCALS) {
			this.#body.local(type);
		}
	}

	// Emits a block's instructions, from its state, and returns how it ends
	#run(id: number): Exit {
		const block = this.#blocks[id];
		const state = this.#states.get(id);
		if (!block || !state) {
			throw new Error(`block ${id} wasn't analyzed`);
		}
		this.#state = [...state];
		this.#nodes = new Map(this.#inherited.get(id));
		for (const pc of block.body) {
			if (!this.#instruction(pc)) {
				return { kind: 'none' };
			}
			this.#dropNodes(pc);
		}
		return this.#exit(block);
	}

	// Forgets the fields an instruction may have moved, or those of a table that's no longer in its register
	#dropNodes(pc: number): void {
		if (!KEEPS_NODES.has(decode(this.#code[pc] ?? 0).op)) {
			this.#nodes.clear();
		}
		const [first, last] = writes(this.#code, pc) ?? [0, -1];
		for (const name of this.#nodes.keys()) {
			const register = Number.parseInt(name, 10);
			if (register >= first && register <= last) {
				this.#nodes.delete(name);
			}
		}
	}

	// Finds each block's state by emitting blocks, for nothing, until the states stop changing, and returns the blocks'
	// successors, without those that compiled code always gives to the interpreter first
	#analyze(): Map<number, number[]> {
		const successors = new Map<number, number[]>();
		const pending = [this.#entry];
		this.#states.set(this.#entry, []);
		for (;;) {
			let id = pending.shift();
			// a loop compiled code doesn't get to, but the interpreter may
			id ??= this.#loops.keys().find(header => !this.#states.has(header));
			if (id === undefined) {
				return successors;
			}
			if (!this.#states.has(id)) {
				this.#states.set(id, this.#entering(id, []));
			}
			this.#startBody();
			const exit = this.#run(id);
			let edges: Edge[] = [];
			if (exit.kind === 'jump') {
				edges = [exit.edge];
			} else if (exit.kind === 'branch') {
				edges = [exit.taken, exit.fall];
			}
			successors.set(id, edges.map(edge => edge.to));
			for (const { to, state, action } of edges) {
				this.#state = state;
				action?.();
				if (this.#merge(to, this.#entering(to, this.#state)) && !pending.includes(to)) {
					pending.push(to);
				}
			}
		}
	}

	// ---- structure, by Ramsey's "Beyond Relooper" translation of a reducible graph

	#tree(block: number, context: Context[]): void {
		const shape = this.#shape;
		const position = (id: number) => shape?.rpo.get(id) ?? 0;
		const merges = (shape?.children.get(block) ?? []).filter(child => shape?.merges.has(child));
		merges.sort((left, right) => position(right) - position(left));
		if (shape?.loopHeaders.has(block)) {
			this.#op(WASM.loop, VOID);
			this.#within(block, merges, [...context, { kind: 'loop', block }]);
			this.#op(WASM.end);
		} else {
			this.#within(block, merges, context);
		}
	}

	#within(block: number, merges: number[], context: Context[]): void {
		const [outer, ...rest] = merges;
		if (outer !== undefined) {
			this.#op(WASM.block, VOID);
			this.#within(block, rest, [...context, { kind: 'block', block: outer }]);
			this.#op(WASM.end);
			this.#tree(outer, context);
			return;
		}
		this.#resume(block, context);
		const exit = this.#run(block);
		if (exit.kind === 'jump') {
			this.#follow(block, exit.edge, context);
		} else if (exit.kind === 'branch') {
			this.#op(WASM.if, VOID);
			this.#follow(block, exit.taken, [...context, { kind: 'if' }]);
			this.#op(WASM.else);
			this.#follow(block, exit.fall, [...context, { kind: 'if' }]);
			this.#op(WASM.end);
		}
	}

	#follow(from: number, edge: Edge, context: Context[]): void {
		this.#state = edge.state;
		edge.action?.();
		for (const [register, known] of (this.#states.get(edge.to) ?? []).entries()) {
			this.#convert(register, this.#known(register), known);
		}
		if (!this.#shape?.merges.has(edge.to) && !this.#shape?.loopHeaders.has(edge.to)) {
			this.#inherited.set(edge.to, edge.nodes);
		}
		this.#go(from, edge.to, context);
	}

	#go(from: number, to: number, context: Context[]): void {
		const shape = this.#shape;
		const backward = (shape?.rpo.get(to) ?? 0) <= (shape?.rpo.get(from) ?? 0);
		if (!backward && !shape?.merges.has(to)) {
			this.#tree(to, context);
			return;
		}
		const kind = backward ? 'loop' : 'block';
		const index = context.findLastIndex(entry => entry.kind === kind && entry.block === to);
		if (index === -1) {
			throw new Error(`no enclosing ${kind} for block ${to}`);
		}
		this.#br(context.length - 1 - index);
	}

	// ---- entering from the interpreter, in a loop

	// The headers of the loops directly in the one that starts with a block, or the outermost ones for the entry
	#innerLoops(block: number): number[] {
		return block === this.#entry ? this.#outer : this.#loops.get(block)?.inner ?? [];
	}

	// The pcs a loop, and those in it, start at
	#starts(header: number): number[] {
		return [this.#blocks[header]?.start ?? 0, ...this.#innerLoops(header).flatMap(inner => this.#starts(inner))];
	}

	// While PC is where a loop in this one starts, goes there, by way of the loops around it
	#resume(block: number, context: Context[]): void {
		const headers = this.#innerLoops(block);
		if (headers.length === 0) {
			return;
		}
		this.#get(PC).#op(WASM.if, VOID);
		for (const header of headers) {
			for (const [index, pc] of this.#starts(header).entries()) {
				this.#get(PC).#i32(pc).#op(WASM.i32Eq);
				if (index > 0) {
					this.#op(WASM.i32Or);
				}
			}
			this.#op(WASM.if, VOID);
			const start = this.#blocks[header]?.start ?? 0;
			this.#get(PC).#i32(start).#op(WASM.i32Eq, WASM.if, VOID);
			this.#expect(header, start);
			this.#i32(0).#set(PC).#op(WASM.end);
			this.#go(block, header, [...context, { kind: 'if' }, { kind: 'if' }]);
			this.#op(WASM.end);
		}
		this.#get(PC).#op(WASM.return, WASM.end);
	}

	// Loads what a loop's header expects from the Lua stack, or leaves the loop to the interpreter when it isn't so
	#expect(header: number, pc: number): void {
		for (const [register, known] of (this.#states.get(header) ?? []).entries()) {
			const slot = this.#slot(register);
			if (known.mask !== ANY) {
				this.#i32(tagBits(known.mask)).#pushTag(slot).#op(WASM.i32ShrU)
					.#i32(1);
				this.#op(WASM.i32And, WASM.i32Eqz).#bailIf(pc);
			}
			if (known.constant !== undefined) {
				this.#pushBits(slot).#i64(known.constant).#op(WASM.i64Ne)
					.#bailIf(pc);
			}
			if (known.cached) {
				this.#load(register, known.mask);
			}
		}
	}


	// ---- how blocks end

	#edge(to: number, action?: () => void): Edge {
		return { to, state: [...this.#state], action, nodes: new Map(this.#nodes) };
	}

	#exit({ term }: Block): Exit {
		switch (term.kind) {
			case 'goto': {
				return { kind: 'jump', edge: this.#edge(term.to) };
			}
			case 'test': {
				return this.#test(term.pc, term.taken, term.fall);
			}
			case 'forprep': {
				return this.#forPrep(term.pc, term.enter, term.skip);
			}
			case 'forloop': {
				return this.#forLoop(term.pc, term.again, term.exit);
			}
			case 'tforloop': {
				const control = decode(this.#code[term.pc] ?? 0).a + 3;
				this.#cache(control);
				this.#pushTag({ register: control }).#i32(0x0F).#op(WASM.i32And);
				const again = this.#edge(term.again, () => {
					this.#refine(control, ANY & ~NIL);
				});
				return { kind: 'branch', taken: again, fall: this.#edge(term.exit) };
			}
			default: {
				this.#return(term.pc);
				return { kind: 'none' };
			}
		}
	}

	#test(pc: number, taken: number, fall: number): Exit {
		const i = decode(this.#code[pc] ?? 0);
		const branch = (onTaken?: () => void, onFall?: () => void): Exit => {
			if (!i.k) {
				this.#op(WASM.i32Eqz);
			}
			return { kind: 'branch', taken: this.#edge(taken, onTaken), fall: this.#edge(fall, onFall) };
		};
		switch (i.op) {
			case OP.TEST: {
				this.#truthy(i.a);
				return branch(() => {
					this.#refine(i.a, i.k ? ANY & ~FALSY : FALSY);
				}, () => {
					this.#refine(i.a, i.k ? FALSY : ANY & ~FALSY);
				});
			}
			case OP.TESTSET: {
				this.#truthy(i.b);
				return branch(() => {
					this.#refine(i.b, i.k ? ANY & ~FALSY : FALSY);
					this.#move(i.a, i.b);
				}, () => {
					this.#refine(i.b, i.k ? FALSY : ANY & ~FALSY);
				});
			}
			case OP.EQ:
			case OP.LT:
			case OP.LE: {
				this.#compare(pc, i);
				return branch();
			}
			case OP.EQK: {
				this.#equalsConstant(i);
				return branch();
			}
			default: {
				this.#compareImmediate(pc, i);
				return branch();
			}
		}
	}

	// Leaves whether a register is neither nil nor false
	#truthy(register: number): void {
		this.#cache(register);
		const { mask } = this.#known(register);
		if ((mask & FALSY) === 0) {
			this.#i32(1);
		} else if ((mask & ~FALSY) === 0) {
			this.#i32(0);
		} else {
			// nil is tag 0 and false tag 1
			this.#i32(1).#pushTag({ register }).#op(WASM.i32LtU);
		}
	}

	// EQ, LT and LE between registers: numbers inline, the rest by the helpers, metamethods by the interpreter
	#compare(pc: number, i: Instruction): void {
		const [left, right] = [{ register: i.a }, { register: i.b }];
		const [intOp, floatOp] = COMPARES[i.op] ?? [0, 0];
		this.#cache(i.a);
		this.#cache(i.b);
		const [leftMask, rightMask] = [this.#mask(left), this.#mask(right)];
		const ints = () => {
			this.#pushBits(left).#pushBits(right).#op(intOp);
		};
		const floats = () => {
			this.#pushFloat(i.a).#pushFloat(i.b).#op(floatOp);
		};
		if (leftMask === rightMask && (leftMask === INT || leftMask === FLOAT)) {
			(leftMask === INT ? ints : floats)();
			return;
		}
		let open = 0;
		for (const [type, emit] of [[INT, ints], [FLOAT, floats]] as const) {
			if ((leftMask & rightMask & type) === 0) {
				continue;
			}

			this.#isType(left, type).#isType(right, type).#op(WASM.i32And, WASM.if, I32);
			emit();
			this.#op(WASM.else);
			open++;
		}
		if (i.op === OP.EQ && (leftMask & rightMask & OBJECT) !== 0) {
			// an object equals itself, whatever its metatable, and a short string nothing else
			this.#pushTag(left).#pushTag(right).#op(WASM.i32Eq);
			this.#pushTag(left).#i32(COLLECTABLE).#op(WASM.i32And, WASM.i32Eqz, WASM.i32Eqz, WASM.i32And);
			this.#pushPointer(left).#pushPointer(right).#op(WASM.i32Eq, WASM.i32And);
			this.#op(WASM.if, I32).#i32(1).#op(WASM.else);
			open++;
			if ((leftMask & rightMask & SHORT) !== 0) {
				this.#isType(left, SHORT).#isType(right, SHORT).#op(WASM.i32And, WASM.if, I32);
				this.#i32(0).#op(WASM.else);
				open++;
			}
		}
		this.#get(STATE).#pushAddress(left).#pushAddress(right);
		if (i.op === OP.EQ) {
			this.#call('eq');
		} else {
			this.#i32(i.op === OP.LE ? 1 : 0).#call('lt');
		}
		this.#set(AUX).#get(AUX).#i32(2)
			.#op(WASM.i32Eq)
			.#bailIf(pc)
			.#get(AUX);
		for (; open > 0; open--) {
			this.#op(WASM.end);
		}
	}

	// Leaves R[A] == K[B], raw, as constants have no metamethods
	#equalsConstant(i: Instruction): void {
		const constant = this.proto.constants[i.b];
		const left = { register: i.a };
		this.#cache(i.a);
		const mask = this.#mask(left);
		// luaV_equalobj's answer when the register is of a type that could be equal, though it isn't the constant's own
		const helper = (type: number) => {
			if ((mask & type) === 0) {
				this.#i32(0);
				return;
			}
			this.#isType(left, type).#op(WASM.if, I32);
			this.#get(STATE).#pushAddress(left).#address(this.#constant(i.b))
				.#call('eq');
			this.#op(WASM.else).#i32(0).#op(WASM.end);
		};
		const number = (type: typeof INT | typeof FLOAT, compare: () => void) => {
			if (mask === type) {
				compare();
				return;
			}
			this.#isType(left, type).#op(WASM.if, I32);
			compare();
			this.#op(WASM.else);
			helper(type === INT ? FLOAT : INT);
			this.#op(WASM.end);
		};
		switch (constant?.type) {
			case 'nil': {
				this.#isType(left, NIL);
				break;
			}
			case 'boolean': {
				this.#isType(left, constant.value ? TRUE : FALSE);
				break;
			}
			case 'integer': {
				number(INT, () => this.#pushBits(left).#i64(constant.value).#op(WASM.i64Eq));
				break;
			}
			case 'float': {
				number(FLOAT, () => this.#pushFloat(i.a).#f64(constant.value).#op(WASM.f64Eq));
				break;
			}
			default: {
				if (constant?.long) {
					helper(LONG);
				} else {
					// short strings are equal when they're the same object
					this.#isType(left, SHORT).#pushPointer(left).#pushPointer(this.#constant(i.b));
					this.#op(WASM.i32Eq, WASM.i32And);
				}
			}
		}
	}

	#compareImmediate(pc: number, i: Instruction): void {
		const [intOp, floatOp] = COMPARES[i.op] ?? [0, 0];
		const left = { register: i.a };
		this.#cache(i.a);
		const mask = this.#mask(left);
		if (mask === INT) {
			this.#pushBits(left).#i64(BigInt(i.sb)).#op(intOp);
			return;
		}
		if (mask === FLOAT) {
			this.#pushFloat(i.a).#f64(i.sb).#op(floatOp);
			return;
		}
		this.#isType(left, INT).#op(WASM.if, I32);
		this.#pushBits(left).#i64(BigInt(i.sb)).#op(intOp);
		this.#op(WASM.else).#isType(left, FLOAT).#op(WASM.if, I32);
		this.#pushFloat(i.a).#f64(i.sb).#op(floatOp);
		this.#op(WASM.else);
		if (i.op === OP.EQI) {
			// other types can't equal a number
			this.#i32(0);
		} else {
			// order metamethods are the interpreter's
			this.#bail(pc);
		}
		this.#op(WASM.end, WASM.end);
	}

	#return(pc: number): void {
		const i = decode(this.#code[pc] ?? 0);
		if (i.op === OP.TAILCALL) {
			this.#helper(pc + 1).#address(this.#slot(i.a)).#i32(i.b)
				.#i32(i.c)
				.#i32(i.k ? 1 : 0);
			this.#call('tailcall').#op(WASM.return);
			return;
		}
		// a return hook is the interpreter's to run
		this.#get(STATE).#memory(WASM.i32Load, L_HOOKMASK).#bailIf(pc);
		// as OP_RETURN's operands: one more than the number of values, how to find the frame of a vararg function, and
		// whether there are variables to close
		let [count, varargs, close] = [i.b, i.c, i.k];
		if (i.op !== OP.RETURN) {
			[count, varargs, close] = [i.op === OP.RETURN0 ? 1 : 2, 0, false];
		}
		if (varargs === 0 && !close && (count === 1 || count === 2)) {
			// luaD_poscall, for a caller that wants as many results as there are
			const value = { register: i.a };
			if (count === 2) {
				this.#cache(i.a);
			}
			this.#get(CI).#memory(WASM.i32Load, CI_STATUS).#i32(0xFF)
				.#op(WASM.i32And);
			this.#i32(count).#op(WASM.i32Eq, WASM.if, VOID);
			this.#get(BASE).#i32(SLOT).#op(WASM.i32Sub)
				.#set(POINTER);
			if (count === 2) {
				this.#get(POINTER).#pushBits(value).#memory(WASM.i64Store, 0);
				this.#get(POINTER).#pushTag(value).#memory(WASM.i32Store8, TAG);
			}
			this.#get(STATE).#get(count === 2 ? BASE : POINTER).#memory(WASM.i32Store, L_TOP);
			this.#get(STATE).#get(CI).#memory(WASM.i32Load, CI_PREVIOUS)
				.#memory(WASM.i32Store, L_CI);
			this.#i32(RETURNED).#op(WASM.return, WASM.end);
		}
		this.#helper(pc + 1).#address(this.#slot(i.a)).#i32(count)
			.#i32(varargs)
			.#i32(close ? 1 : 0);
		this.#call('return').#i32(RETURNED).#op(WASM.return);
	}

	// ---- numeric for loops

	// A loop whose only instruction assigns a constant or the index to each element can fill the whole range at once.
	#fillArray(pc: number, base: number): void {
		const store = decode(this.#code[pc + 1] ?? 0);
		if (decode(this.#code[pc] ?? 0).bx !== 1 || store.op !== OP.SETTABLE || store.b !== base + 2
			|| (!store.k && store.c !== base + 2) || this.#known(store.a).mask !== TABLE) {
			return;
		}
		this.#get(STATE).#pushPointer({ register: store.a }).#pushBits({ register: base + 1 });
		if (store.k) {
			this.#address(this.#constant(store.c));
		} else {
			this.#i32(0);
		}
		this.#call('fill').#op(WASM.i32Eqz, WASM.i32And);
	}

	#forPrep(pc: number, enter: number, skip: number): Exit {
		const { a } = decode(this.#code[pc] ?? 0);
		const [init, limit, step] = [{ register: a }, { register: a + 1 }, { register: a + 2 }];
		const by = this.#known(a + 2).constant;
		const integers = this.#mask(init) === INT && this.#mask(step) === INT;
		if (integers && this.#mask(limit) === INT && by !== undefined && by !== 0n) {
			this.#cache(a);
			this.#cache(a + 1);
			this.#pushBits(init).#pushBits(limit).#op(by > 0n ? WASM.i64GtS : WASM.i64LtS, WASM.i32Eqz);
			if (by === 1n && this.#known(a).constant === 1n) {
				this.#fillArray(pc, a);
			}
			const entered = this.#edge(enter, () => {
				// R[A] := the iterations left, R[A+1] := the step, R[A+2] := the control variable
				const [low, high] = by > 0n ? [init, limit] : [limit, init];
				this.#pushBits(high).#pushBits(low).#op(WASM.i64Sub);
				if (by !== 1n && by !== -1n) {
					// unsigned, as the smallest integer has no negation
					this.#i64(BigInt.asIntN(64, by > 0n ? by : -by)).#op(WASM.i64DivU);
				}
				this.#set(INT_Y).#pushBits(init).#set(INT_X);
				this.#setNumber(a, INT, () => this.#get(INT_Y));
				this.#setNumber(a + 1, INT, () => this.#i64(by), by);
				this.#setNumber(a + 2, INT, () => this.#get(INT_X));
			});
			this.#forgetFrom(a);
			return { kind: 'branch', taken: entered, fall: this.#edge(skip) };
		}
		// the loop is over integers when its initial value and step are, whatever its limit is
		let mask = NUMBER;
		if (integers) {
			mask = INT;
		} else if ((this.#mask(init) & INT) === 0 || (this.#mask(step) & INT) === 0) {
			mask = FLOAT;
		}
		this.#helper(pc + 1).#address(this.#slot(a)).#call('forprep')
			.#op(WASM.i32Eqz);
		this.#forgetFrom(a);
		const entered = this.#edge(enter, () => {
			this.#know(a, mask, false);
			this.#know(a + 1, mask, false, integers ? by : undefined);
			this.#know(a + 2, mask, false);
		});
		return { kind: 'branch', taken: entered, fall: this.#edge(skip) };
	}

	#forLoop(pc: number, again: number, exit: number): Exit {
		const { a } = decode(this.#code[pc] ?? 0);
		const [left, step, control] = [{ register: a }, { register: a + 1 }, { register: a + 2 }];
		let next: Edge;
		if (this.#mask(step) === INT) {
			this.#cache(a);
			this.#pushBits(left).#op(WASM.i64Eqz, WASM.i32Eqz);
			next = this.#edge(again, () => {
				this.#setNumber(a, INT, () => this.#pushBits(left).#i64(1n).#op(WASM.i64Sub));
				this.#cache(a + 2);
				this.#setNumber(a + 2, INT, () => this.#pushBits(control).#pushInteger(step).#op(WASM.i64Add));
			});
		} else {
			// over floats, or over what the helper finds out
			this.#get(STATE).#address(this.#slot(a)).#call('forloop');
			next = this.#edge(again, () => {
				this.#know(a, this.#mask(left), false);
				this.#know(a + 2, this.#mask(control), false);
			});
		}
		this.#forgetFrom(a);
		return { kind: 'branch', taken: next, fall: this.#edge(exit) };
	}

	// ---- instructions

	// Emits the instruction at pc, returning false when compiled code can't go on from it
	#instruction(pc: number): boolean {
		const word = this.#code[pc] ?? 0;
		const i = decode(word);
		const next = pc + 1;
		const ra = this.#slot(i.a);
		// NEWTABLE and SETLIST have fields of their own, vB and vC, and more of vC in the EXTRAARG after them when k
		const vb = (word >>> 16) & 0x3F;
		const vc = (word >>> 22) + (i.k ? ((this.#code[next] ?? 0) >>> 7) * 1024 : 0);
		switch (i.op) {
			case OP.MOVE: {
				this.#move(i.a, i.b);
				return true;
			}
			case OP.LOADI: {
				this.#setNumber(i.a, INT, () => this.#i64(BigInt(i.sbx)), BigInt(i.sbx));
				return true;
			}
			case OP.LOADF: {
				this.#setNumber(i.a, FLOAT, () => this.#f64(i.sbx));
				return true;
			}
			case OP.LOADK: {
				this.#loadConstant(i.a, i.bx);
				return true;
			}
			case OP.LOADKX: {
				this.#loadConstant(i.a, (this.#code[next] ?? 0) >>> 7);
				return true;
			}
			case OP.LOADFALSE:
			case OP.LFALSESKIP: {
				this.#setTag(i.a, FALSE);
				return true;
			}
			case OP.LOADTRUE: {
				this.#setTag(i.a, TRUE);
				return true;
			}
			case OP.LOADNIL: {
				for (let register = i.a; register <= i.a + i.b; register++) {
					this.#setTag(register, NIL);
				}
				return true;
			}
			case OP.GETUPVAL: {
				this.#writeAny(i.a, this.#upvalue(i.b));
				this.#know(i.a, ANY, true);
				return true;
			}
			case OP.SETUPVAL: {
				const value = { register: i.a };
				this.#cache(i.a);
				const { local } = this.#upvalue(i.b);
				this.#get(local).#pushBits(value).#memory(WASM.i64Store, 0);
				this.#get(local).#pushTag(value).#memory(WASM.i32Store8, TAG);
				this.#barrier('barrier', AUX, value);
				return true;
			}
			case OP.GETTABUP: {
				this.#getField(pc, i.a, this.#upvalueTable(i.b), i.c);
				return true;
			}
			case OP.GETTABLE: {
				this.#getTable(pc, i);
				return true;
			}
			case OP.GETI: {
				this.#cache(i.b);
				this.#i64(BigInt(i.c - 1)).#set(INT_X);
				this.#getIndex(pc, i.a, { register: i.b }, () => this.#i64(BigInt(i.c)).#call('geti'));
				return true;
			}
			case OP.GETFIELD: {
				this.#cache(i.b);
				this.#getField(pc, i.a, { register: i.b }, i.c);
				return true;
			}
			case OP.SETTABUP: {
				const value = this.#value(i);
				this.#setField(pc, this.#upvalueTable(i.a), i.b, value);
				return true;
			}
			case OP.SETTABLE: {
				this.#setTable(pc, i);
				return true;
			}
			case OP.SETI: {
				const value = this.#value(i);
				this.#cache(i.a);
				this.#i64(BigInt(i.b - 1)).#set(INT_X);
				this.#setIndex(pc, { register: i.a }, value, () => this.#i64(BigInt(i.b)).#pushAddress(value).#call('seti'));
				return true;
			}
			case OP.SETFIELD: {
				const value = this.#value(i);
				this.#cache(i.a);
				this.#setField(pc, { register: i.a }, i.b, value);
				return true;
			}
			case OP.NEWTABLE: {
				const size = vb === 0 && vc === 0 ? this.#arraySize(pc + 2, i.a) : 0;
				this.#helper(pc + 2).#address(ra).#i32(vb > 0 ? 2 ** (vb - 1) : 0)
					.#i32(size || (this.#endsWithCall(pc + 2, i.a) ? vc + 1 : vc))
					.#call('newtable');
				// before the state below, as the collector clears the registers past this one
				this.#forgetFrom(i.a);
				if (this.#captured.has(i.a)) {
					this.#op(WASM.drop);
				} else {
					this.#op(WASM.i64ExtendI32U).#set(this.#local(i.a, I64));
				}
				this.#reloadBase();
				this.#forgetCaptured();
				this.#know(i.a, TABLE, true);
				return true;
			}
			case OP.SELF: {
				this.#move(i.a + 1, i.b);
				// the original register, so that errors name the variable
				this.#helper(next).#address(ra).#address(this.#slot(i.b))
					.#pushPointer(this.#constant(i.c));
				this.#call('getfield').#afterCode(next);
				this.#forgetCaptured();
				this.#know(i.a, ANY, false);
				return true;
			}
			case OP.ADDI: {
				return this.#arith(pc, i.a, OP.ADD, { register: i.b }, { int: BigInt(i.sc), float: i.sc });
			}
			case OP.SHRI: {
				// luaV_shiftr(x, n) is luaV_shiftl(x, -n)
				return this.#arith(pc, i.a, OP.SHL, { register: i.b }, { int: BigInt(-i.sc), float: -i.sc });
			}
			case OP.SHLI: {
				// the immediate is what's shifted
				return this.#arith(pc, i.a, OP.SHL, { int: BigInt(i.sc), float: i.sc }, { register: i.b });
			}
			case OP.UNM: {
				return this.#arith(pc, i.a, OP.UNM, { int: 0n, float: 0 }, { register: i.b });
			}
			case OP.BNOT: {
				return this.#arith(pc, i.a, OP.BXOR, { register: i.b }, { int: -1n, float: -1 });
			}
			case OP.NOT: {
				this.#truthy(i.b);
				this.#set(AUX).#i32(TAGS.get(FALSE) ?? 0).#i32(TAGS.get(TRUE) ?? 0)
					.#get(AUX)
					.#op(WASM.select);
				const tag = this.#captured.has(i.a) ? SCRATCH_TAG : this.#local(i.a, I32);
				this.#set(tag).#get(BASE).#get(tag)
					.#memory(WASM.i32Store8, ra.offset + TAG);
				this.#know(i.a, FALSE | TRUE, true);
				return true;
			}
			case OP.LEN: {
				this.#length(pc, i);
				return true;
			}
			case OP.CONCAT: {
				this.#helper(next).#address(ra).#i32(i.b)
					.#call('concat')
					.#op(WASM.i32Eqz)
					.#bailIf(pc);
				this.#reloadBase();
				this.#forgetCaptured();
				this.#forgetFrom(i.a);
				this.#know(i.a, SHORT | LONG, false);
				return true;
			}
			case OP.CLOSE: {
				this.#helper(next).#address(ra).#call('close')
					.#afterCode(next);
				this.#forgetCaptured();
				// a __close metamethod's frame goes over the registers from here
				this.#forgetFrom(i.a);
				return true;
			}
			case OP.TBC: {
				this.#helper(next).#address(ra).#call('tbc');
				return true;
			}
			case OP.CALL: {
				if (i.b === 3 && i.c === 2 && this.#byteCall(pc, i.a)) {
					this.#get(STATE).#address(ra).#call('byte')
						.#set(AUX);
					this.#get(AUX).#i32(0).#op(WASM.i32LtS)
						.#bailIf(pc);
					this.#forgetFrom(i.a);
					this.#setNumber(i.a, INT, () => this.#get(AUX).#op(WASM.i64ExtendI32U));
				} else if (i.b === 0) {
					this.#helper(next).#address(ra).#i32(i.b)
						.#i32(i.c - 1)
						.#call('call');
					this.#afterCall(next, i.a);
				} else {
					this.#callFunction(next, i.a, i.b, i.c - 1);
				}
				return true;
			}
			case OP.TFORPREP: {
				this.#helper(next).#address(ra).#call('tforprep');
				this.#forgetFrom(i.a);
				return true;
			}
			case OP.TFORCALL: {
				this.#helper(next).#address(ra).#i32(i.c)
					.#call('tforcall');
				this.#afterCall(next, i.a + 3);
				return true;
			}
			case OP.SETLIST: {
				this.#helper(next).#address(ra).#i32(vb)
					.#i32(vc)
					.#call('setlist');
				return true;
			}
			case OP.CLOSURE: {
				this.#helper(next).#address(ra).#i32(i.bx)
					.#call('closure')
					.#reloadBase();
				this.#forgetCaptured();
				this.#forgetFrom(i.a);
				this.#know(i.a, OTHER, false);
				return true;
			}
			case OP.VARARG: {
				this.#helper(next).#address(ra).#i32(i.c - 1)
					.#i32(i.k ? i.b : -1)
					.#call('vararg')
					.#reloadBase();
				this.#forgetFrom(i.a);
				return true;
			}
			case OP.VARARGPREP: {
				this.#helper(next).#call('varargprep').#reloadBase();
				this.#forgetFrom(0);
				return true;
			}
			default: {
				return this.#registerArith(pc, i);
			}
		}
	}

	#registerArith(pc: number, i: Instruction): boolean {
		const left = { register: i.b };
		if (ARITH[i.op]) {
			return this.#arith(pc, i.a, i.op, left, { register: i.c });
		}
		const op = ARITH_K[i.op];
		const constant = this.proto.constants[i.c];
		if (op !== undefined && constant?.type === 'integer') {
			return this.#arith(pc, i.a, op, left, { int: constant.value, float: Number(constant.value) });
		}
		if (op !== undefined && constant?.type === 'float') {
			return this.#arith(pc, i.a, op, left, { float: constant.value });
		}
		// what's left is rare: the interpreter's
		this.#bail(pc);
		return false;
	}

	// The name is just a hint. The helper checks the actual function before reading a byte.
	#byteCall(pc: number, register: number): boolean {
		for (let at = pc - 1; at >= Math.max(0, pc - 3); at--) {
			const { op, a, c } = decode(this.#code[at] ?? 0);
			if (a === register) {
				const key = this.proto.constants[c];
				return (op === OP.GETFIELD || op === OP.SELF) && key?.type === 'string' && key.value === 'byte';
			}
		}
		return false;
	}

	// Calls a compiled Lua function from here when nothing is in the way, as V8 can then inline small ones, and leaves
	// anything else to the helper, which does the same as this in C
	#callFunction(next: number, to: number, count: number, results: number): void {
		const ra = this.#slot(to);
		const frame = this.#namedLocal('call:frame', I32);
		const depth = this.#namedLocal('call:depth', I32);
		this.#uses.code = true;
		this.#op(WASM.block, VOID, WASM.block, VOID, WASM.block, VOID);
		this.#get(ra.local).#memory(WASM.i32Load8U, ra.offset + TAG).#i32(TAG_LUA_FUNCTION)
			.#op(WASM.i32Ne)
			.#brIf(0);
		this.#get(ra.local).#memory(WASM.i32Load, ra.offset).#memory(WASM.i32Load, CL_P)
			.#set(POINTER);
		this.#get(POINTER).#memory(WASM.i32Load, P_DIRECT).#set(AUX)
			.#get(AUX)
			.#op(WASM.i32Eqz)
			.#brIf(0);
		this.#get(CI).#memory(WASM.i32Load, CI_NEXT).#set(frame)
			.#get(frame)
			.#op(WASM.i32Eqz)
			.#brIf(0);
		this.#get(STATE).#memory(WASM.i32Load, L_HOOKMASK).#brIf(0);
		this.#i32(MAX_DEPTH - 1).#get(STATE).#memory(WASM.i32Load, L_DEPTH)
			.#set(depth)
			.#get(depth)
			.#op(WASM.i32LtS)
			.#brIf(0);
		// missing arguments are the helper's to set
		this.#i32(count - 1).#get(POINTER).#memory(WASM.i32Load8U, P_NUMPARAMS)
			.#op(WASM.i32LtS)
			.#brIf(0);

		// room for the function's registers
		this.#address({ local: ra.local, offset: ra.offset + (count * SLOT) }).#set(NEXT);
		this.#get(POINTER).#memory(WASM.i32Load8U, P_MAXSTACKSIZE).#i32(4)
			.#op(WASM.i32Shl)
			.#set(NODE);
		this.#get(NODE).#get(STATE).#memory(WASM.i32Load, L_STACK_LAST)
			.#get(NEXT)
			.#op(WASM.i32Sub, WASM.i32LtS, WASM.i32Eqz)
			.#brIf(0);

		this.#get(STATE).#get(NEXT).#memory(WASM.i32Store, L_TOP);
		this.#get(CI).#get(CODE).#i32(next * 4)
			.#op(WASM.i32Add)
			.#memory(WASM.i32Store, CI_SAVEDPC);
		this.#get(frame).#address(ra).#memory(WASM.i32Store, 0);
		this.#get(frame).#address({ local: ra.local, offset: ra.offset + SLOT }).#get(NODE)
			.#op(WASM.i32Add)
			.#memory(WASM.i32Store, CI_TOP);
		this.#get(frame).#i32(results + 1).#memory(WASM.i32Store, CI_STATUS);
		this.#get(frame).#get(POINTER).#memory(WASM.i32Load, P_CODE)
			.#memory(WASM.i32Store, CI_SAVEDPC);
		this.#get(frame).#i32(0).#memory(WASM.i32Store, CI_TRAP);
		this.#get(STATE).#get(frame).#memory(WASM.i32Store, L_CI);
		this.#get(STATE).#get(depth).#i32(1)
			.#op(WASM.i32Add)
			.#memory(WASM.i32Store, L_DEPTH);
		this.#get(STATE).#get(frame).#i32(0)
			.#get(AUX);
		this.#body.byte(WASM.callIndirect).u32(this.module.typeIndex(COMPILED_TYPE)).u32(0);
		this.#set(AUX).#get(AUX).#i32(RETURNED)
			.#op(WASM.i32Ne, WASM.if, VOID);
		this.#get(STATE).#get(frame).#get(AUX)
			.#call('finish')
			.#set(AUX)
			.#br(2)
			.#op(WASM.end);
		this.#get(STATE).#get(depth).#memory(WASM.i32Store, L_DEPTH)
			.#br(2)
			.#op(WASM.end);

		this.#helper(next).#address(ra).#i32(count)
			.#i32(results)
			.#call('call')
			.#set(AUX)
			.#op(WASM.end);
		this.#get(AUX).#i32(0).#op(WASM.i32LtS, WASM.if, VOID)
			.#get(AUX)
			.#op(WASM.return, WASM.end, WASM.end);
		this.#afterCode(next);
		this.#forgetCaptured();
		this.#forgetFrom(to);
	}

	// After a call: a yield, or a Lua function for the interpreter to start, leaves compiled code
	#afterCall(next: number, results: number): void {
		this.#set(AUX).#get(AUX).#i32(0)
			.#op(WASM.i32LtS, WASM.if, VOID)
			.#get(AUX)
			.#op(WASM.return, WASM.end);
		this.#afterCode(next);
		this.#forgetCaptured();
		this.#forgetFrom(results);
	}

	#loadConstant(register: number, index: number): void {
		const constant = this.proto.constants[index];
		if (constant?.type === 'integer') {
			this.#setNumber(register, INT, () => this.#i64(constant.value), constant.value);
		} else if (constant?.type === 'float') {
			this.#setNumber(register, FLOAT, () => this.#f64(constant.value));
		} else {
			const bits = this.#captured.has(register) ? INT_Z : this.#local(register, I64);
			this.#pushBits(this.#constant(index)).#set(bits);
			this.#get(BASE).#get(bits).#memory(WASM.i64Store, register * SLOT);
			this.#setTag(register, constant?.type === 'string' && constant.long ? LONG : SHORT);
		}
	}

	// Where upvalue n's value is, by its address in POINTER, with the upvalue itself in AUX
	#upvalue(index: number): Ref {
		this.#uses.closure = true;
		this.#get(CL).#memory(WASM.i32Load, CL_UPVALS + (index * 4)).#set(AUX);
		this.#get(AUX).#memory(WASM.i32Load, UPVAL_V).#set(POINTER);
		return { local: POINTER, offset: 0 };
	}

	// The same in AUX, which finding a field leaves alone
	#upvalueTable(index: number): Ref {
		const { local } = this.#upvalue(index);
		this.#get(local).#set(AUX);
		return { local: AUX, offset: 0 };
	}

	// luaC_barrier or luaC_barrierback, for a value stored in the object in 'object': when the value is an object too, and
	// the other is black
	#barrier(name: 'barrier' | 'barrierback', object: number, value: Source): void {
		const mask = this.#mask(value);
		if ((mask & OBJECT) === 0) {
			return;
		}
		// light userdata and C functions are of OTHER types, but not objects
		const sure = (mask & ~(SHORT | LONG | TABLE)) === 0;
		if (!sure) {
			this.#pushTag(value).#i32(COLLECTABLE).#op(WASM.i32And, WASM.if, VOID);
		}
		this.#get(object).#memory(WASM.i32Load8U, MARKED).#i32(BLACK)
			.#op(WASM.i32And, WASM.if, VOID);
		this.#get(STATE).#get(object).#pushAddress(value)
			.#call(name)
			.#op(WASM.end);
		if (!sure) {
			this.#op(WASM.end);
		}
	}

	// R[C], or K[C] when the instruction's k flag is set
	#value(i: Instruction): Source {
		if (i.k) {
			return this.#constant(i.c);
		}
		this.#cache(i.c);
		return { register: i.c };
	}

	// ---- tables

	// X := a key less 1, or for one that isn't an integer, an index past any array
	#indexFrom(key: { register: number; }): void {
		this.#pushBits(key).#i64(1n).#op(WASM.i64Sub);
		if (this.#mask(key) !== INT) {
			this.#i64(-1n).#isType(key, INT).#op(WASM.select);
		}
		this.#set(INT_X);
	}

	#getTable(pc: number, i: Instruction): void {
		const [table, key] = [{ register: i.b }, { register: i.c }];
		this.#cache(i.b);
		this.#cache(i.c);
		if ((this.#mask(key) & INT) === 0) {
			this.#helper(pc + 1).#address(this.#slot(i.a)).#pushAddress(table)
				.#pushAddress(key)
				.#call('gettable')
				.#afterCode(pc + 1);
			this.#forgetCaptured();
			this.#know(i.a, ANY, false);
			return;
		}
		this.#indexFrom(key);
		this.#getIndex(pc, i.a, table, () => this.#pushAddress(key).#call('gettable'));
	}

	// Leaves the block this is in, for the slow case after it, unless 'table' holds a table whose array part has the
	// 0-based index in X, with the table then in POINTER and its array in ARRAY
	#checkArray(table: Source): void {
		if (this.#mask(table) !== TABLE) {
			this.#pushTag(table).#i32(TAGS.get(TABLE) ?? 0).#op(WASM.i32Ne)
				.#brIf(0);
		}
		this.#pushPointer(table).#set(POINTER);
		this.#get(INT_X).#get(POINTER).#memory(WASM.i32Load, T_ASIZE)
			.#op(WASM.i64ExtendI32U, WASM.i64LtU, WASM.i32Eqz)
			.#brIf(0);
		this.#get(POINTER).#memory(WASM.i32Load, T_ARRAY).#set(ARRAY);
	}

	// The address of the array part's value for the index in X: values go down from the array pointer
	#valueAddress(): this {
		return this.#get(ARRAY).#get(INT_X).#op(WASM.i32WrapI64)
			.#i32(3)
			.#op(WASM.i32Shl, WASM.i32Sub)
			.#i32(8)
			.#op(WASM.i32Sub);
	}

	// The address 4 bytes before the array part's tag for the index in X: tags go up from after a length hint
	#tagAddress(): this {
		return this.#get(ARRAY).#get(INT_X).#op(WASM.i32WrapI64, WASM.i32Add);
	}

	// R[to] := table[X + 1], from the array part when it's there, or by the helper 'slow' calls with its last arguments
	#getIndex(pc: number, to: number, table: Source, slow: () => void): void {
		this.#op(WASM.block, VOID, WASM.block, VOID);
		this.#checkArray(table);
		this.#tagAddress().#memory(WASM.i32Load8U, 4).#set(SCRATCH_TAG);
		this.#get(SCRATCH_TAG).#i32(0x0F).#op(WASM.i32And, WASM.i32Eqz)
			.#brIf(0);
		this.#valueAddress().#set(AUX);
		this.#writeAny(to, { local: AUX, offset: 0 }, SCRATCH_TAG);
		this.#br(1).#op(WASM.end);
		this.#helper(pc + 1).#address(this.#slot(to)).#pushAddress(table);
		slow();
		this.#afterCode(pc + 1).#reload(to);
		this.#op(WASM.end);
		this.#forgetCaptured();
		this.#know(to, ANY, true);
	}

	#setTable(pc: number, i: Instruction): void {
		const [table, key] = [{ register: i.a }, { register: i.b }];
		const value = this.#value(i);
		this.#cache(i.a);
		this.#cache(i.b);
		const slow = () => this.#pushAddress(key).#pushAddress(value).#call('settable');
		if ((this.#mask(key) & INT) === 0) {
			this.#helper(pc + 1).#pushAddress(table);
			slow().#afterCode(pc + 1);
			this.#forgetCaptured();
			return;
		}
		this.#indexFrom(key);
		this.#setIndex(pc, table, value, slow);
	}

	// Reserve an empty array when a fixed loop immediately fills it, either by index or by appending.
	#arraySize(pc: number, register: number): number {
		const [start, limit, step, loop] = [0, 1, 2, 3].map(offset => decode(this.#code[pc + offset] ?? 0));
		if (start?.op !== OP.LOADI || limit?.op !== OP.LOADI || step?.op !== OP.LOADI || loop?.op !== OP.FORPREP
			|| start.a !== loop.a || limit.a !== loop.a + 1 || step.a !== loop.a + 2 || step.sbx !== 1
			|| loop.a !== register + 1 || this.#captured.has(register)) {
			return 0;
		}
		const count = limit.sbx - start.sbx + 1;
		if (count < 1 || count > 65536 || loop.bx > 32) {
			return 0;
		}
		const end = pc + 3 + loop.bx;
		const store = decode(this.#code[end] ?? 0);
		if (store.op !== OP.SETTABLE || store.a !== register) {
			return 0;
		}
		const length = decode(this.#code[pc + 4] ?? 0);
		const add = decode(this.#code[pc + 5] ?? 0);
		const append = length.op === OP.LEN && length.b === register && add.op === OP.ADDI
			&& add.b === length.a && add.sc === 1 && store.b === add.a;
		if (!append && (start.sbx !== 1 || store.b !== step.a)) {
			return 0;
		}
		// A nil value might leave the table sparse, so only reserve for constants, the index or a concatenation.
		const last = decode(this.#code[end - 1] ?? 0);
		const dense = store.k ? this.proto.constants[store.c]?.type !== 'nil'
			: store.c === step.a || (last.op === OP.CONCAT && last.a === store.c);
		if (!dense) {
			return 0;
		}
		const allowed: Set<number> = new Set([OP.MOVE, OP.LOADK, OP.LOADI, OP.CONCAT]);
		for (let at = pc + (append ? 7 : 4); at < end; at++) {
			const { op, a } = decode(this.#code[at] ?? 0);
			if (a <= store.b || !allowed.has(op)) {
				return 0;
			}
		}
		return count;
	}

	// Whether the constructor that made the table in a register, going on from pc, ends with a call or ..., as in {f()}. One
	// value from it is the most likely, so the array gets room for it, and wl_b_setlist sees to any other number.
	#endsWithCall(pc: number, register: number): boolean {
		for (let at = pc; at < this.#code.length; at++) {
			const word = this.#code[at] ?? 0;
			const i = decode(word);
			if (i.op === OP.SETLIST && i.a === register) {
				return ((word >>> 16) & 0x3F) === 0;
			}
			const [first, last] = writes(this.#code, at) ?? [0, -1];
			if (register >= first && register <= last) {
				return false;
			}
		}
		return false;
	}

	#storeValue(value: Source, address: () => void): void {
		if ((this.#mask(value) & ~TAG_ONLY) !== 0) {
			address();
			this.#pushBits(value).#memory(WASM.i64Store, 0);
		}
	}

	// table[X + 1] := value in the array part, when the slot has a value or the table no metatable, or by a helper
	#setIndex(pc: number, table: Source, value: Source, slow: () => void): void {
		this.#op(WASM.block, VOID, WASM.block, VOID);
		this.#checkArray(table);
		this.#tagAddress().#set(AUX);
		this.#get(AUX).#memory(WASM.i32Load8U, 4).#i32(0x0F)
			.#op(WASM.i32And);
		this.#get(POINTER).#memory(WASM.i32Load, T_METATABLE).#op(WASM.i32Eqz, WASM.i32Or, WASM.i32Eqz)
			.#brIf(0);
		this.#get(AUX).#pushTag(value).#memory(WASM.i32Store8, 4);
		this.#storeValue(value, () => this.#valueAddress());
		this.#barrier('barrierback', POINTER, value);
		this.#br(1).#op(WASM.end);
		this.#helper(pc + 1).#pushAddress(table);
		slow();
		this.#afterCode(pc + 1).#op(WASM.end);
		this.#forgetCaptured();
	}

	// R[to] := table[K[key]], a short string, from the hash part when the key has a value there
	#getField(pc: number, to: number, table: Source, key: number): void {
		this.#op(WASM.block, VOID, WASM.block, VOID);
		this.#fieldNode(table, key);
		this.#checkNode();
		this.#writeAny(to, { local: NODE, offset: 0 }, SCRATCH_TAG);
		this.#br(1).#op(WASM.end);
		this.#helper(pc + 1).#address(this.#slot(to)).#pushAddress(table)
			.#pushPointer(this.#constant(key))
			.#call('getfield');
		this.#afterCode(pc + 1).#reload(to);
		this.#op(WASM.end);
		this.#forgetCaptured();
		this.#know(to, ANY, true);
	}

	#setField(pc: number, table: Source, key: number, value: Source): void {
		this.#op(WASM.block, VOID, WASM.block, VOID);
		// luaH_psetshortstr's fast case: the key has a node, and a value or no metatable that could have __newindex
		if (this.#fieldNode(table, key)) {
			this.#pushPointer(table).#set(POINTER);
		}
		this.#get(NODE).#memory(WASM.i32Load8U, TAG).#i32(0x0F)
			.#op(WASM.i32And, WASM.i32Eqz, WASM.if, VOID);
		this.#get(POINTER).#memory(WASM.i32Load, T_METATABLE).#brIf(1);
		// as invalidateTMcache does
		this.#get(POINTER).#get(POINTER).#memory(WASM.i32Load8U, T_FLAGS)
			.#i32(~METHOD_FLAGS)
			.#op(WASM.i32And)
			.#memory(WASM.i32Store8, T_FLAGS)
			.#op(WASM.end);
		this.#storeValue(value, () => this.#get(NODE));
		this.#get(NODE).#pushTag(value).#memory(WASM.i32Store8, TAG);
		this.#barrier('barrierback', POINTER, value);
		this.#br(1).#op(WASM.end);
		this.#helper(pc + 1).#pushAddress(table).#address(this.#constant(key))
			.#pushAddress(value)
			.#call('setfield');
		this.#afterCode(pc + 1).#op(WASM.end);
		this.#forgetCaptured();
	}

	// Does what #findField does, but for a field found before in the block uses its node, leaving POINTER as it is and
	// returning true
	#fieldNode(table: Source, key: number): boolean {
		if (!('register' in table) || this.#captured.has(table.register)) {
			this.#findField(table, key);
			return false;
		}
		const name = `${table.register}:${key}`;
		const local = this.#namedLocal(`node:${name}`, I32);
		const found = this.#nodes.has(name);
		if (found) {
			this.#get(local).#set(NODE).#get(NODE)
				.#op(WASM.i32Eqz)
				.#brIf(0);
		} else {
			this.#nodes.set(name, local);
			this.#findField(table, key);
			this.#get(NODE).#set(local);
		}
		return found;
	}

	// Leaves the block this is in when NODE has no value, else has its tag in SCRATCH_TAG
	#checkNode(): void {
		this.#get(NODE).#memory(WASM.i32Load8U, TAG).#set(SCRATCH_TAG);
		this.#get(SCRATCH_TAG).#i32(0x0F).#op(WASM.i32And, WASM.i32Eqz)
			.#brIf(0);
	}

	/**
	 * Finds the node of the table in 'table' whose key is the short string K[key], as luaH_getshortstr does, leaving it in
	 * NODE and the table in POINTER, or without one leaves the block this is in.
	 */
	#findField(table: Source, key: number): void {
		if (this.#mask(table) !== TABLE) {
			this.#pushTag(table).#i32(TAGS.get(TABLE) ?? 0).#op(WASM.i32Ne)
				.#brIf(0);
		}
		this.#pushPointer(table).#set(POINTER);
		const string = SCRATCH_TAG;
		this.#pushPointer(this.#constant(key)).#set(string);
		// node + (hash & ~(-1 << lsizenode)) * the size of a node
		this.#get(POINTER).#memory(WASM.i32Load, T_NODE).#get(string)
			.#memory(WASM.i32Load, TS_HASH);
		this.#i32(-1).#get(POINTER).#memory(WASM.i32Load8U, T_LSIZENODE)
			.#op(WASM.i32Shl)
			.#i32(-1)
			.#op(WASM.i32Xor, WASM.i32And);
		this.#i32(NODE_SIZE).#op(WASM.i32Mul, WASM.i32Add).#set(NODE);
		this.#op(WASM.block, VOID, WASM.loop, VOID);
		this.#get(NODE).#memory(WASM.i32Load, NODE_KEY).#get(string)
			.#op(WASM.i32Eq);
		this.#get(NODE).#memory(WASM.i32Load8U, NODE_KEY_TAG).#i32(TAGS.get(SHORT) ?? 0)
			.#op(WASM.i32Eq, WASM.i32And)
			.#brIf(1);
		this.#get(NODE).#memory(WASM.i32Load, NODE_NEXT).#set(NEXT);
		this.#get(NEXT).#op(WASM.i32Eqz).#brIf(2);
		this.#get(NODE).#get(NEXT).#i32(NODE_SIZE)
			.#op(WASM.i32Mul, WASM.i32Add)
			.#set(NODE);
		this.#br(0).#op(WASM.end, WASM.end);
	}

	#length(pc: number, i: Instruction): void {
		const source = { register: i.b };
		this.#cache(i.b);
		const mask = this.#mask(source);
		// each case leaves the outer block, or its own for the next
		this.#op(WASM.block, VOID);
		if ((mask & TABLE) !== 0) {
			this.#op(WASM.block, VOID);
			if (mask !== TABLE) {
				this.#pushTag(source).#i32(TAGS.get(TABLE) ?? 0).#op(WASM.i32Ne)
					.#brIf(0);
			}
			this.#pushPointer(source).#set(POINTER);
			this.#get(POINTER).#memory(WASM.i32Load, T_METATABLE).#brIf(0);
			// Lua 5.5's length hint, at array[0]: a border there or just after it, as after t[#t + 1] = v. From 1 to 2 less
			// than the array's size, the tags after it are in the array
			this.#get(POINTER).#memory(WASM.i32Load, T_ASIZE).#i32(2)
				.#op(WASM.i32LtU)
				.#brIf(0);
			this.#get(POINTER).#memory(WASM.i32Load, T_ARRAY).#set(ARRAY);
			this.#get(ARRAY).#memory(WASM.i32Load, 0).#set(AUX);
			this.#get(AUX).#i32(1).#op(WASM.i32Sub)
				.#get(POINTER)
				.#memory(WASM.i32Load, T_ASIZE)
				.#i32(2);
			this.#op(WASM.i32Sub, WASM.i32LtU, WASM.i32Eqz).#brIf(0);
			const present = (offset: number) => this.#get(ARRAY).#get(AUX).#op(WASM.i32Add)
				.#memory(WASM.i32Load8U, offset)
				.#i32(0x0F)
				.#op(WASM.i32And);
			present(3).#op(WASM.i32Eqz).#brIf(0);
			present(4).#op(WASM.if, VOID);
			present(5).#brIf(1);
			this.#get(AUX).#i32(1).#op(WASM.i32Add)
				.#set(AUX);
			this.#get(ARRAY).#get(AUX).#memory(WASM.i32Store, 0)
				.#op(WASM.end);
			this.#writeNumber(i.a, INT, () => this.#get(AUX).#op(WASM.i64ExtendI32U));
			this.#br(1).#op(WASM.end);
		}
		for (const [type, load, offset, extend] of [[SHORT, WASM.i32Load8S, TS_SHRLEN, WASM.i64ExtendI32S], [LONG, WASM.i32Load, TS_LNGLEN, WASM.i64ExtendI32U]] as const) {
			if ((mask & type) === 0) {
				continue;
			}

			this.#isType(source, type).#op(WASM.if, VOID);
			this.#writeNumber(i.a, INT, () => this.#pushPointer(source).#memory(load, offset).#op(extend));
			this.#br(1).#op(WASM.end);
		}
		this.#helper(pc + 1).#address(this.#slot(i.a)).#pushAddress(source)
			.#call('len')
			.#afterCode(pc + 1);
		// __len may give anything, but it's rare enough to leave what follows to the interpreter
		this.#get(BASE).#memory(WASM.i32Load8U, (i.a * SLOT) + TAG).#i32(TAGS.get(INT) ?? 0)
			.#op(WASM.i32Ne)
			.#bailIf(pc + 1);
		if (!this.#captured.has(i.a)) {
			this.#load(i.a, INT);
		}
		this.#op(WASM.end);
		this.#forgetCaptured();
		this.#know(i.a, INT, true);
	}

	// ---- arithmetic

	#operandMask(operand: Operand): number {
		if ('register' in operand) {
			return this.#known(operand.register).mask;
		}
		return operand.int === undefined ? FLOAT : INT;
	}

	#constantOf(operand: Operand): bigint | undefined {
		return 'register' in operand ? this.#known(operand.register).constant : operand.int;
	}

	#pushInteger(operand: Operand): this {
		const constant = this.#constantOf(operand);
		if (constant === undefined && 'register' in operand) {
			return this.#pushBits(operand);
		}
		return this.#i64(constant ?? 0n);
	}

	// The operand as a float, giving the instruction to the interpreter when it's no number
	#pushNumber(pc: number, operand: Operand): this {
		if (!('register' in operand)) {
			return this.#f64(operand.float);
		}
		const { mask } = this.#known(operand.register);
		if (mask === FLOAT) {
			return this.#pushFloat(operand.register);
		}
		if (mask === INT) {
			return this.#pushBits(operand).#op(WASM.f64ConvertI64S);
		}
		this.#isType(operand, FLOAT).#op(WASM.if, F64).#pushFloat(operand.register)
			.#op(WASM.else);
		if ((mask & ~NUMBER) !== 0) {
			this.#pushTag(operand).#i32(TAGS.get(INT) ?? 0).#op(WASM.i32Ne)
				.#bailIf(pc);
		}
		return this.#pushBits(operand).#op(WASM.f64ConvertI64S, WASM.end);
	}

	// Leaves whether the operands are both integers, unless that's known: then leaves nothing, and returns true
	#knownIntegers(...operands: Operand[]): boolean {
		let known = true;
		for (const operand of operands) {
			if ((!('register' in operand) || this.#operandMask(operand) === INT)) {
				continue;
			}

			this.#isType(operand, INT);
			if (!known) {
				this.#op(WASM.i32And);
			}
			known = false;
		}
		return known;
	}

	// An arithmetic instruction, which the interpreter runs again for anything but numbers, to go on to the MMBIN after
	// it. Returns false when it always does.
	#arith(pc: number, to: number, op: number, left: Operand, right: Operand): boolean {
		// a negation is of the right operand, with 0 as the left
		const negation = op === OP.UNM;
		const arith: Arith = negation ? { int: 'sub', float: 'sub' } : ARITH[op] ?? {};
		const registers = [left, right].filter(operand => 'register' in operand);
		for (const { register } of registers) {
			this.#cache(register);
		}
		const [leftMask, rightMask] = [this.#operandMask(left) & NUMBER, this.#operandMask(right) & NUMBER];
		const canInt = arith.int !== undefined && (leftMask & rightMask & INT) !== 0;
		const canFloat = arith.float !== undefined && !(canInt && leftMask === INT && rightMask === INT);
		if (leftMask === 0 || rightMask === 0 || (!canInt && !canFloat)) {
			this.#bail(pc);
			return false;
		}
		let result = FLOAT;
		if (canInt) {
			result = canFloat ? NUMBER : INT;
			const known = this.#knownIntegers(left, right);
			if (canFloat) {
				this.#op(WASM.if, VOID);
			} else if (!known) {
				this.#op(WASM.i32Eqz).#bailIf(pc);
			}
			this.#intOp(pc, arith.int ?? 'add', left, right);
			this.#writeNumber(to, INT, () => this.#get(INT_X), result);
			if (canFloat) {
				this.#op(WASM.else);
			}
		}
		if (canFloat) {
			if (negation) {
				this.#pushNumber(pc, right).#op(WASM.f64Neg).#set(FLOAT_X);
			} else {
				this.#floatOp(pc, arith.float ?? 'add', left, right);
			}
			this.#writeNumber(to, FLOAT, () => this.#get(FLOAT_X), result);
			if (canInt) {
				this.#op(WASM.end);
			}
		}
		for (const { register } of registers) {
			// the code only went on with numbers
			if (register !== to) {
				this.#refine(register, result === INT ? INT : NUMBER);
			}
		}
		this.#know(to, result, true);
		return true;
	}

	// X := left op right, for integers, giving the instruction to the interpreter to raise division by zero
	#intOp(pc: number, op: IntOp, left: Operand, right: Operand): void {
		const simple = INT_WASM[op];
		if (simple !== undefined) {
			this.#pushInteger(left).#pushInteger(right).#op(simple)
				.#set(INT_X);
			return;
		}
		const constant = this.#constantOf(right);
		if (op === 'shl' || op === 'shr') {
			this.#pushInteger(left).#set(INT_X);
			if (constant !== undefined) {
				this.#shiftBy(op === 'shl' ? constant : -constant);
			} else if (op === 'shl') {
				this.#pushInteger(right).#set(INT_Y).#shiftLeft();
			} else {
				this.#i64(0n).#pushInteger(right).#op(WASM.i64Sub)
					.#set(INT_Y)
					.#shiftLeft();
			}
			return;
		}
		if (constant !== undefined && constant > 0n) {
			this.#divideBy(op === 'mod', left, constant);
			return;
		}
		this.#pushInteger(left).#set(INT_X).#pushInteger(right)
			.#set(INT_Y);
		this.#get(INT_Y).#op(WASM.i64Eqz).#bailIf(pc);
		// m % -1 is 0 and m // -1 is -m, which wasm would trap on for the smallest integer
		this.#get(INT_Y).#i64(-1n).#op(WASM.i64Eq, WASM.if, VOID);
		if (op === 'mod') {
			this.#i64(0n).#set(INT_X).#op(WASM.else);
			// r = m % n; if (r != 0 && (r ^ n) < 0) r += n
			this.#get(INT_X).#get(INT_Y).#op(WASM.i64RemS)
				.#set(INT_Z);
			this.#get(INT_Z).#op(WASM.i64Eqz, WASM.i32Eqz).#get(INT_Z)
				.#get(INT_Y)
				.#op(WASM.i64Xor)
				.#i64(0n)
				.#op(WASM.i64LtS, WASM.i32And, WASM.if, VOID);
			this.#get(INT_Z).#get(INT_Y).#op(WASM.i64Add)
				.#set(INT_Z)
				.#op(WASM.end);
		} else {
			this.#i64(0n).#get(INT_X).#op(WASM.i64Sub)
				.#set(INT_X)
				.#op(WASM.else);
			// q = m / n; if ((m ^ n) < 0 && q * n != m) q -= 1
			this.#get(INT_X).#get(INT_Y).#op(WASM.i64DivS)
				.#set(INT_Z);
			this.#get(INT_X).#get(INT_Y).#op(WASM.i64Xor)
				.#i64(0n)
				.#op(WASM.i64LtS);
			this.#get(INT_Z).#get(INT_Y).#op(WASM.i64Mul)
				.#get(INT_X)
				.#op(WASM.i64Ne, WASM.i32And, WASM.if, VOID);
			this.#get(INT_Z).#i64(1n).#op(WASM.i64Sub)
				.#set(INT_Z)
				.#op(WASM.end);
		}
		this.#get(INT_Z).#set(INT_X).#op(WASM.end);
	}

	// X := left % divisor or left // divisor, rounding down, for a positive constant
	#divideBy(modulo: boolean, left: Operand, divisor: bigint): void {
		if ((divisor & (divisor - 1n)) === 0n) {
			this.#pushInteger(left);
			if (modulo) {
				this.#i64(divisor - 1n).#op(WASM.i64And).#set(INT_X);
			} else {
				this.#i64(BigInt(divisor.toString(2).length - 1)).#op(WASM.i64ShrS).#set(INT_X);
			}
			return;
		}
		this.#pushInteger(left).#set(INT_Y).#get(INT_Y)
			.#i64(divisor)
			.#op(WASM.i64RemS)
			.#set(INT_Z);
		// when the remainder is negative, it goes up by the divisor, and the quotient down by one
		if (modulo) {
			this.#get(INT_Z).#get(INT_Z).#i64(63n)
				.#op(WASM.i64ShrS)
				.#i64(divisor)
				.#op(WASM.i64And, WASM.i64Add)
				.#set(INT_X);
		} else {
			this.#get(INT_Y).#i64(divisor).#op(WASM.i64DivS)
				.#get(INT_Z)
				.#i64(63n)
				.#op(WASM.i64ShrS, WASM.i64Add)
				.#set(INT_X);
		}
	}

	// X := luaV_shiftl(X, by)
	#shiftBy(by: bigint): void {
		if (by >= 64n || by <= -64n) {
			this.#i64(0n).#set(INT_X);
		} else if (by < 0n) {
			this.#get(INT_X).#i64(-by).#op(WASM.i64ShrU)
				.#set(INT_X);
		} else {
			this.#get(INT_X).#i64(by).#op(WASM.i64Shl)
				.#set(INT_X);
		}
	}

	// X := luaV_shiftl(X, Y): left for positive Y, logical right for negative, 0 past 63
	#shiftLeft(): void {
		this.#get(INT_Y).#i64(0n).#op(WASM.i64LtS, WASM.if, I64);
		this.#get(INT_X).#i64(0n).#get(INT_Y)
			.#op(WASM.i64Sub, WASM.i64ShrU)
			.#i64(0n)
			.#get(INT_Y)
			.#i64(-64n)
			.#op(WASM.i64GtS, WASM.select);
		this.#op(WASM.else);
		this.#get(INT_X).#get(INT_Y).#op(WASM.i64Shl)
			.#i64(0n)
			.#get(INT_Y)
			.#i64(64n)
			.#op(WASM.i64LtS, WASM.select);
		this.#op(WASM.end).#set(INT_X);
	}

	// F := left op right, for numbers that aren't both integers, or an operation on floats alone
	#floatOp(pc: number, op: FloatOp, left: Operand, right: Operand): void {
		const simple = FLOAT_WASM[op];
		this.#pushNumber(pc, left);
		if (op === 'pow' && 'float' in right && right.float === 2) {
			// as luai_numpow does
			this.#set(FLOAT_X).#get(FLOAT_X).#get(FLOAT_X)
				.#op(WASM.f64Mul)
				.#set(FLOAT_X);
			return;
		}
		this.#pushNumber(pc, right);
		if (simple !== undefined) {
			this.#op(simple);
		} else if (op === 'idiv') {
			this.#op(WASM.f64Div, WASM.f64Floor);
		} else {
			this.#call(op === 'mod' ? 'fmod' : 'pow');
		}
		this.#set(FLOAT_X);
	}

	compile(): FunctionBody | undefined {
		const bytecode = new Map(this.#blocks.map(block => [block.id, targets(block)]));
		const shape = structure(bytecode, this.#entry);
		if (!shape) {
			return undefined;
		}
		const { loops, outer } = findLoops(bytecode, shape);
		this.#loops = loops;
		this.#outer = outer;
		this.#findWanted();
		const compiled = new Map(this.#analyze().entries().map(([block, next]) => [block, [...next, ...this.#innerLoops(block)]]));
		this.#shape = structure(compiled, this.#entry);
		if (!this.#shape) {
			return undefined;
		}

		this.#startBody();
		this.#get(CI).#memory(WASM.i32Load, 0).#set(POINTER);
		this.#get(POINTER).#i32(SLOT).#op(WASM.i32Add)
			.#set(BASE);
		const { constants, code, closure } = this.#uses;
		if (constants || code || closure) {
			this.#get(POINTER).#memory(WASM.i32Load, 0).#set(CL);
		}
		if (constants || code) {
			this.#get(CL).#memory(WASM.i32Load, CL_P).#set(AUX);
		}
		if (constants) {
			this.#get(AUX).#memory(WASM.i32Load, P_K).#set(CONSTANTS);
		}
		if (code) {
			this.#get(AUX).#memory(WASM.i32Load, P_CODE).#set(CODE);
		}
		this.#tree(this.#entry, []);
		this.#op(WASM.unreachable);
		return this.#body;
	}
}

/** Compiles the functions in the given modules into 'module', adding their indices to 'table'. */
function isWorthCompiling({ code }: Proto): boolean {
	if (code.length <= MAX_STRAIGHT_CODE) {
		return true;
	}
	const loops = code.some((word) => {
		const { op, sj } = decode(word);
		return op === OP.FORLOOP || op === OP.TFORLOOP || (op === OP.JMP && sj < 0);
	});
	return loops && code.length <= MAX_CODE;
}

export function compileBaseline(chunks: Map<string, Proto>, module: BaselineModule, table: number[]): BaselineInfo[] {
	const infos: BaselineInfo[] = [];
	for (const [name, main] of chunks) {
		for (const node of protoNodes(main)) {
			// a main chunk runs once, when its module loads, which the build's snapshot usually does
			if (node.proto === main || !isWorthCompiling(node.proto)) {
				continue;
			}
			const body = new FunctionCompiler(node.proto, module).compile();
			if (!body) {
				continue;
			}

			table.push(module.add(COMPILED_TYPE, body));
			infos.push({ module: name, path: node.path, line: node.proto.linedefined, name: functionName(node), slot: table.length - 1 });
		}
	}
	return infos;
}
