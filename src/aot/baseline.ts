// Compiles Lua functions with loops to wasm that does what the interpreter does, an instruction at a time, on the same
// Lua stack (csrc/baseline.c runs it). Each instruction's common case is compiled inline or to a call into lua.wasm;
// anything else returns the instruction's index, and the interpreter runs the function on from there. So compiled code
// leaves the interpreter's semantics, errors and yields as they are, and only saves decoding and dispatching.
import { functionName, protoNodes } from './analyze.js';
import { OP, decode } from './opcodes.js';
import {
	F64,
	FunctionBody,
	I32,
	I64,
} from './wasm.js';

import type { Proto } from './bytecode.js';
import type { Instruction } from './opcodes.js';
import type { FuncType } from './wasm.js';

/** What compiling needs of the module the functions go in. */
export interface BaselineModule {
	add: (type: FuncType, body: FunctionBody) => number;
	imported: (name: string) => number;
}

export interface BaselineInfo {
	module: string;
	path: number[];
	line: number;
	name: string | undefined;
	/** index in the function table, from where kernels.wasm's entries start */
	slot: number;
}

// opcodes opcodes.ts leaves unnamed
const GETTABUP = 11;
const GETTABLE = 12;
const GETI = 13;
const GETFIELD = 14;
const SETTABUP = 15;
const SETTABLE = 16;
const SETI = 17;
const SETFIELD = 18;
const NEWTABLE = 19;
const LEN = 52;
const CONCAT = 53;
const VARARGPREP = 83;

// tags, with the collectable bit where the value is an object (lobject.h)
const T_NIL = 0x00;
const T_FALSE = 0x01;
const T_TRUE = 0x11;
const T_INT = 0x03;
const T_FLOAT = 0x13;
const T_SHORT = 0x44;
const T_LONG = 0x54;
const T_TABLE = 0x45;
const COLLECTABLE = 0x40;
const BLACK = 0x20;

// layouts csrc/baseline.c checks
const SLOT = 16;
const TAG = 8;
const CI_TRAP = 20;
const CL_P = 12;
const CL_UPVALS = 16;
const P_K = 48;
const P_CODE = 52;
const UPVAL_V = 8;
const MARKED = 5;
const TS_SHRLEN = 7;
const TS_LNGLEN = 12;
const TS_HASH = 8;
const T_LSIZENODE = 7;
const T_NODE = 16;
// Node: the value as a TValue, then the key's tag, the offset to the next node in the chain, and the key
const NODE_SIZE = 24;
const NODE_KEY_TAG = 9;
const NODE_NEXT = 12;
const NODE_KEY = 16;
const T_ASIZE = 8;
const T_ARRAY = 12;
const T_METATABLE = 20;


const WASM = {
	unreachable: 0x00,
	block: 0x02,
	loop: 0x03,
	if: 0x04,
	else: 0x05,
	end: 0x0B,
	br: 0x0C,
	brIf: 0x0D,
	brTable: 0x0E,
	return: 0x0F,
	call: 0x10,
	drop: 0x1A,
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
	i32And: 0x71,
	i32Or: 0x72,
	i32Mul: 0x6C,
	i32Shl: 0x74,
	i64Add: 0x7C,
	i64Sub: 0x7D,
	i64Mul: 0x7E,
	i64DivS: 0x7F,
	i64RemS: 0x81,
	i64And: 0x83,
	i64Or: 0x84,
	i64Xor: 0x85,
	i64Shl: 0x86,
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
} as const;

const VOID = 0x40;

// the function's parameters and the locals every compiled function has
const STATE = 0;
const CI = 1;
const PC = 2;
const BASE = 3;
const CONSTANTS = 4;
const CODE = 5;
const CL = 6;

/** Where a value is: a register or constant, at an offset from a local holding an address. */
interface Ref {
	local: number;
	offset: number;
}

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

const INT_WASM: Partial<Record<IntOp, number>> = { add: WASM.i64Add, sub: WASM.i64Sub, mul: WASM.i64Mul, band: WASM.i64And, bor: WASM.i64Or, bxor: WASM.i64Xor };
const FLOAT_WASM: Partial<Record<FloatOp, number>> = { add: WASM.f64Add, sub: WASM.f64Sub, mul: WASM.f64Mul, div: WASM.f64Div };

/** The jump an instruction makes besides going on to the next, or undefined. */
function branchTarget(code: Uint32Array, pc: number, i: Instruction): number | undefined {
	switch (i.op) {
		case OP.JMP: {
			return pc + 1 + i.sj;
		}
		case OP.LFALSESKIP: {
			return pc + 2;
		}
		case OP.FORPREP: {
			return pc + i.bx + 2;
		}
		case OP.FORLOOP:
		case OP.TFORLOOP: {
			return pc + 1 - i.bx;
		}
		case OP.TFORPREP: {
			return pc + 1 + i.bx;
		}
		default: {
			if (i.op >= OP.EQ && i.op <= OP.TESTSET) {
				// a test's next instruction is the jump it takes or skips
				return pc + 2 + decode(code[pc + 1] ?? 0).sj;
			}
			return undefined;
		}
	}
}

/** Whether a function is worth compiling: it loops, so its instructions run more than once a call. */
function loops(proto: Proto): boolean {
	return proto.code.some((word) => {
		const i = decode(word);
		return i.op === OP.FORLOOP || i.op === OP.TFORLOOP || (i.op === OP.JMP && i.sj < 0);
	});
}

class FunctionCompiler {
	readonly #body = new FunctionBody(3);
	readonly #code: Uint32Array;
	readonly #leaders: number[];
	readonly #blockAt = new Map<number, number>();
	#block = 0;
	// blocks and ifs opened inside the current block's code
	#depth = 0;
	// whether the code emitted so far can't fall through to the next instruction
	#ended = false;
	readonly #i32: number[];
	readonly #i64: number[];
	readonly #f64: number[];

	constructor(readonly proto: Proto, readonly module: BaselineModule) {
		this.#code = proto.code;
		const body = this.#body;
		for (const local of [BASE, CONSTANTS, CODE, CL]) {
			if (body.local(I32) !== local) {
				throw new Error('locals out of order');
			}
		}
		this.#i32 = [body.local(I32), body.local(I32), body.local(I32), body.local(I32)];
		this.#i64 = [body.local(I64), body.local(I64), body.local(I64)];
		this.#f64 = [body.local(F64), body.local(F64)];
		this.#leaders = this.#findLeaders();
		for (const [index, pc] of this.#leaders.entries()) {
			this.#blockAt.set(pc, index);
		}
	}

	// Where blocks start: wherever the interpreter may come back in, and wherever compiled code jumps
	#findLeaders(): number[] {
		const code = this.#code;
		const leaders = new Set<number>([0]);
		for (let pc = 0; pc < code.length; pc++) {
			const i = decode(code[pc] ?? 0);
			const target = branchTarget(code, pc, i);
			if (target !== undefined) {
				leaders.add(target);
				leaders.add(pc + (i.op >= OP.EQ && i.op <= OP.TESTSET ? 2 : 1));
			}
			if ([OP.CALL, VARARGPREP, OP.TFORCALL].includes(i.op)) {
				leaders.add(pc + 1);
			}
		}
		return [...leaders].filter(pc => pc < code.length).toSorted((left, right) => left - right);
	}

	// The closure's prototype, constants and code, from the closure address left on the stack
	#cl(): void {
		const body = this.#body;
		body.set(CL);
		body.get(CL).byte(WASM.i32Load).u32(2)
			.u32(CL_P)
			.set(this.#i32[0] ?? 0);
		body.get(this.#i32[0] ?? 0).byte(WASM.i32Load).u32(2)
			.u32(P_K)
			.set(CONSTANTS);
		body.get(this.#i32[0] ?? 0).byte(WASM.i32Load).u32(2)
			.u32(P_CODE)
			.set(CODE);
	}

	#reg(register: number): Ref {
		return { local: BASE, offset: register * SLOT };
	}

	#constant(index: number): Ref {
		return { local: CONSTANTS, offset: index * SLOT };
	}

	// R[C], or K[C] when the instruction's k flag is set
	#rk(i: Instruction): Ref {
		return i.k ? this.#constant(i.c) : this.#reg(i.c);
	}

	#tag(ref: Ref): this {
		this.#body.get(ref.local).byte(WASM.i32Load8U).u32(0)
			.u32(ref.offset + TAG);
		return this;
	}

	#int(ref: Ref): this {
		this.#body.get(ref.local).byte(WASM.i64Load).u32(3)
			.u32(ref.offset);
		return this;
	}

	#float(ref: Ref): this {
		this.#body.get(ref.local).byte(WASM.f64Load).u32(3)
			.u32(ref.offset);
		return this;
	}

	#pointer(ref: Ref): this {
		this.#body.get(ref.local).byte(WASM.i32Load).u32(2)
			.u32(ref.offset);
		return this;
	}

	#address(ref: Ref): this {
		const body = this.#body;
		body.get(ref.local);
		if (ref.offset !== 0) {
			body.byte(WASM.i32Const).s32(ref.offset).byte(WASM.i32Add);
		}
		return this;
	}

	// Stores the i64 or f64 that emit leaves, and a tag
	#store(ref: Ref, type: typeof I64 | typeof F64, tag: number, emit: () => void): void {
		const body = this.#body;
		body.get(ref.local);
		emit();
		body.byte(type === I64 ? WASM.i64Store : WASM.f64Store).u32(3).u32(ref.offset);
		this.#setTag(ref, tag);
	}

	#setTag(ref: Ref, tag: number): void {
		this.#body.get(ref.local).byte(WASM.i32Const).s32(tag)
			.byte(WASM.i32Store8)
			.u32(0)
			.u32(ref.offset + TAG);
	}

	#copy(to: Ref, from: Ref): void {
		const body = this.#body;
		body.get(to.local);
		this.#int(from);
		body.byte(WASM.i64Store).u32(3).u32(to.offset);
		body.get(to.local);
		this.#tag(from);
		body.byte(WASM.i32Store8).u32(0).u32(to.offset + TAG);
	}

	// The address of 'ci->u.l.savedpc' the interpreter keeps while it runs the instruction at pc: the next one
	#savedpc(pc: number): void {
		this.#body.get(CODE).byte(WASM.i32Const).s32((pc + 1) * 4)
			.byte(WASM.i32Add);
	}

	#call(name: string): void {
		this.#body.byte(WASM.call).u32(this.module.imported(name));
	}

	#bail(pc: number): void {
		this.#body.byte(WASM.i32Const).s32(pc).byte(WASM.return);
	}

	// Gives the instruction to the interpreter when the i32 on the stack is zero
	#bailIfZero(pc: number): void {
		const body = this.#body;
		body.byte(WASM.i32Eqz, WASM.if, VOID);
		this.#bail(pc);
		body.byte(WASM.end);
	}

	// Base again, after a call that may have moved the stack
	#reloadBase(): void {
		this.#body.get(CI).byte(WASM.i32Load).u32(2)
			.u32(0)
			.byte(WASM.i32Const)
			.s32(SLOT)
			.byte(WASM.i32Add)
			.set(BASE);
	}

	#if(): void {
		this.#body.byte(WASM.if, VOID);
		this.#depth++;
	}

	#else(): void {
		this.#body.byte(WASM.else);
	}

	#end(): void {
		this.#body.byte(WASM.end);
		this.#depth--;
	}

	#jump(target: number): void {
		const body = this.#body;
		const index = this.#blockAt.get(target);
		if (index === undefined) {
			throw new Error(`no block at ${target}`);
		}
		if (index > this.#block) {
			body.byte(WASM.br).u32(this.#depth + (index - this.#block - 1));
		} else {
			body.byte(WASM.i32Const).s32(target).set(PC);
			body.byte(WASM.br).u32(this.#depth + (this.#leaders.length - 1 - this.#block));
		}
	}

	// A jump back, which first lets the interpreter run a hook set meanwhile (as luaV_execute's updatetrap does)
	#jumpBack(target: number): void {
		const body = this.#body;
		body.get(CI).byte(WASM.i32Load).u32(2)
			.u32(CI_TRAP);
		body.byte(WASM.if, VOID);
		this.#bail(target);
		body.byte(WASM.end);
		this.#jump(target);
	}

	#goto(target: number): void {
		if (target < 0 || this.#blockAt.get(target) === undefined) {
			this.#bail(target);
			return;
		}
		const index = this.#blockAt.get(target) ?? 0;
		if (index <= this.#block) {
			this.#jumpBack(target);
		} else {
			this.#jump(target);
		}
	}

	// Jumps to 'target' when the i32 on the stack is k (as 1 or 0), else to pc + 2, past the test's jump
	#condJump(pc: number, expected: boolean, target: number): void {
		if (!expected) {
			this.#body.byte(WASM.i32Eqz);
		}
		this.#if();
		this.#goto(target);
		this.#end();
		this.#goto(pc + 2);
		this.#ended = true;
	}

	// Compiles the instruction at pc, returning the next one's
	#instruction(pc: number): number {
		const i = decode(this.#code[pc] ?? 0);
		const body = this.#body;
		const ra = this.#reg(i.a);
		switch (i.op) {
			case OP.MOVE: {
				this.#copy(ra, this.#reg(i.b));
				return pc + 1;
			}
			case OP.LOADI: {
				this.#store(ra, I64, T_INT, () => body.byte(WASM.i64Const).s64(BigInt(i.sbx)));
				return pc + 1;
			}
			case OP.LOADF: {
				this.#store(ra, F64, T_FLOAT, () => body.byte(WASM.f64Const).f64(i.sbx));
				return pc + 1;
			}
			case OP.LOADK: {
				this.#loadConstant(ra, i.bx);
				return pc + 1;
			}
			case OP.LOADKX: {
				this.#loadConstant(ra, (this.#code[pc + 1] ?? 0) >>> 7);
				return pc + 2;
			}
			case OP.LOADFALSE: {
				this.#setTag(ra, T_FALSE);
				return pc + 1;
			}
			case OP.LFALSESKIP: {
				this.#setTag(ra, T_FALSE);
				this.#goto(pc + 2);
				this.#ended = true;
				return pc + 1;
			}
			case OP.LOADTRUE: {
				this.#setTag(ra, T_TRUE);
				return pc + 1;
			}
			case OP.LOADNIL: {
				for (let register = i.a; register <= i.a + i.b; register++) {
					this.#setTag(this.#reg(register), T_NIL);
				}
				return pc + 1;
			}
			case OP.GETUPVAL: {
				this.#upvalue(i.b);
				this.#copy(ra, { local: this.#i32[1] ?? 0, offset: 0 });
				return pc + 1;
			}
			case OP.SETUPVAL: {
				this.#setUpvalue(i);
				return pc + 1;
			}
			case GETTABUP: {
				this.#upvalue(i.b);
				this.#getField(pc, ra, { local: this.#i32[1] ?? 0, offset: 0 }, i.c);
				return pc + 1;
			}
			case GETTABLE: {
				this.#getTable(pc, i);
				return pc + 1;
			}
			case GETI: {
				this.#getI(pc, i);
				return pc + 1;
			}
			case GETFIELD: {
				this.#getField(pc, ra, this.#reg(i.b), i.c);
				return pc + 1;
			}
			case SETTABUP: {
				this.#upvalue(i.a);
				this.#setField(pc, { local: this.#i32[1] ?? 0, offset: 0 }, i.b, this.#rk(i));
				return pc + 1;
			}
			case SETTABLE: {
				this.#setTable(pc, ra, this.#reg(i.b), this.#rk(i));
				return pc + 1;
			}
			case SETI: {
				this.#setI(pc, ra, i.b, this.#rk(i));
				return pc + 1;
			}
			case SETFIELD: {
				this.#setField(pc, ra, i.b, this.#rk(i));
				return pc + 1;
			}
			case NEWTABLE: {
				this.#newTable(pc, i);
				return pc + 2;
			}
			case OP.SELF: {
				this.#copy(this.#reg(i.a + 1), this.#reg(i.b));
				// from the copy, since ra may be the object's register
				this.#getField(pc, ra, this.#reg(i.a + 1), i.c);
				return pc + 1;
			}
			case OP.ADDI: {
				this.#arith(pc, ra, OP.ADD, this.#reg(i.b), { int: BigInt(i.sc), float: i.sc });
				return pc + 2;
			}
			case OP.SHRI:
			case OP.SHLI: {
				this.#shiftImmediate(pc, i);
				return pc + 2;
			}
			case OP.UNM: {
				this.#unm(pc, ra, this.#reg(i.b));
				return pc + 1;
			}
			case OP.BNOT: {
				const rb = this.#reg(i.b);
				this.#tag(rb);
				body.byte(WASM.i32Const).s32(T_INT).byte(WASM.i32Ne);
				this.#if();
				this.#bail(pc);
				this.#end();
				this.#store(ra, I64, T_INT, () => {
					this.#int(rb);
					body.byte(WASM.i64Const).s64(-1n).byte(WASM.i64Xor);
				});
				return pc + 1;
			}
			case OP.NOT: {
				this.#falsy(this.#reg(i.b));
				body.byte(WASM.if, VOID);
				this.#setTag(ra, T_TRUE);
				body.byte(WASM.else);
				this.#setTag(ra, T_FALSE);
				body.byte(WASM.end);
				return pc + 1;
			}
			case LEN: {
				this.#len(pc, ra, this.#reg(i.b));
				return pc + 1;
			}
			case CONCAT: {
				body.get(STATE).get(CI);
				this.#savedpc(pc);
				this.#address(ra);
				body.byte(WASM.i32Const).s32(i.b);
				this.#call('concat');
				this.#bailIfZero(pc);
				this.#reloadBase();
				return pc + 1;
			}
			case OP.JMP: {
				this.#goto(pc + 1 + i.sj);
				this.#ended = true;
				return pc + 1;
			}
			case OP.EQ:
			case OP.LT:
			case OP.LE: {
				this.#compare(pc, i);
				return pc + 1;
			}
			case OP.EQK: {
				this.#eqK(i);
				this.#condJump(pc, i.k, branchTarget(this.#code, pc, i) ?? 0);
				return pc + 1;
			}
			case OP.EQI:
			case OP.LTI:
			case OP.LEI:
			case OP.GTI:
			case OP.GEI: {
				this.#compareImmediate(pc, i);
				return pc + 1;
			}
			case OP.TEST: {
				this.#falsy(ra);
				body.byte(WASM.i32Eqz);
				this.#condJump(pc, i.k, branchTarget(this.#code, pc, i) ?? 0);
				return pc + 1;
			}
			case OP.TESTSET: {
				// if R[B] is falsy, as k says, skip the jump; else R[A] := R[B] and jump
				const target = branchTarget(this.#code, pc, i) ?? 0;
				this.#falsy(this.#reg(i.b));
				if (!i.k) {
					body.byte(WASM.i32Eqz);
				}
				this.#if();
				this.#goto(pc + 2);
				this.#end();
				this.#copy(ra, this.#reg(i.b));
				this.#goto(target);
				this.#ended = true;
				return pc + 1;
			}
			case OP.CALL: {
				this.#callInstruction(pc, i);
				return pc + 1;
			}
			case OP.FORPREP: {
				body.get(STATE).get(CI);
				this.#savedpc(pc);
				this.#address(ra);
				this.#call('forprep');
				this.#if();
				this.#goto(pc + i.bx + 2);
				this.#end();
				return pc + 1;
			}
			case OP.FORLOOP: {
				this.#forLoop(pc, i);
				return pc + 1;
			}
			case OP.TFORCALL: {
				body.get(STATE).get(CI);
				this.#savedpc(pc);
				this.#address(ra);
				body.byte(WASM.i32Const).s32(i.c);
				this.#call('tforcall');
				this.#bailIfZero(pc);
				return pc + 1;
			}
			case OP.TFORLOOP: {
				this.#tag(this.#reg(i.a + 3));
				body.byte(WASM.i32Const).s32(0x0F).byte(WASM.i32And);
				this.#if();
				this.#goto(pc + 1 - i.bx);
				this.#end();
				return pc + 1;
			}
			case OP.CLOSURE: {
				body.get(STATE).get(CI);
				this.#savedpc(pc);
				this.#address(ra);
				body.byte(WASM.i32Const).s32(i.bx);
				this.#call('closure');
				this.#reloadBase();
				return pc + 1;
			}
			default: {
				const arith = ARITH[i.op];
				if (arith) {
					this.#arith(pc, ra, i.op, this.#reg(i.b), this.#reg(i.c));
					return pc + 2;
				}
				const op = ARITH_K[i.op];
				const constant = this.proto.constants[i.c];
				if (op !== undefined && (constant?.type === 'integer' || constant?.type === 'float')) {
					const value = constant.type === 'integer' ? { int: constant.value, float: Number(constant.value) } : { float: constant.value };
					this.#arith(pc, ra, op, this.#reg(i.b), value);
					return pc + 2;
				}
				// everything else (calls to Lua functions, returns, varargs, metamethods): the interpreter's
				this.#bail(pc);
				this.#ended = true;
				return pc + 1;
			}
		}
	}

	#loadConstant(ra: Ref, index: number): void {
		const constant = this.proto.constants[index];
		const body = this.#body;
		switch (constant?.type) {
			case 'integer': {
				this.#store(ra, I64, T_INT, () => body.byte(WASM.i64Const).s64(constant.value));
				break;
			}
			case 'float': {
				this.#store(ra, F64, T_FLOAT, () => body.byte(WASM.f64Const).f64(constant.value));
				break;
			}
			default: {
				this.#copy(ra, this.#constant(index));
			}
		}
	}

	// The address of upvalue n's value, in this.#i32[1]
	#upvalue(index: number): void {
		const body = this.#body;
		body.get(CL).byte(WASM.i32Load).u32(2)
			.u32(CL_UPVALS + (index * 4))
			.set(this.#i32[2] ?? 0);
		body.get(this.#i32[2] ?? 0).byte(WASM.i32Load).u32(2)
			.u32(UPVAL_V)
			.set(this.#i32[1] ?? 0);
	}

	#setUpvalue(i: Instruction): void {
		const body = this.#body;
		const ra = this.#reg(i.a);
		const uv = this.#i32[2] ?? 0;
		this.#upvalue(i.b);
		this.#copy({ local: this.#i32[1] ?? 0, offset: 0 }, ra);
		// luaC_barrier, when the value is an object and the upvalue black
		this.#tag(ra);
		body.byte(WASM.i32Const).s32(COLLECTABLE).byte(WASM.i32And);
		body.byte(WASM.if, VOID);
		body.get(uv).byte(WASM.i32Load8U).u32(0)
			.u32(MARKED)
			.byte(WASM.i32Const)
			.s32(BLACK)
			.byte(WASM.i32And);
		body.byte(WASM.if, VOID);
		body.get(STATE).get(uv);
		this.#address(ra);
		this.#call('barrier');
		body.byte(WASM.end, WASM.end);
	}

	// luaC_barrierback for a value stored in the table in 'table', when the value is an object and the table black
	#barrierBack(table: number, value: Ref): void {
		const body = this.#body;
		this.#tag(value);
		body.byte(WASM.i32Const).s32(COLLECTABLE).byte(WASM.i32And);
		body.byte(WASM.if, VOID);
		body.get(table).byte(WASM.i32Load8U).u32(0)
			.u32(MARKED)
			.byte(WASM.i32Const)
			.s32(BLACK)
			.byte(WASM.i32And);
		body.byte(WASM.if, VOID);
		body.get(STATE).get(table);
		this.#address(value);
		this.#call('barrierback');
		body.byte(WASM.end, WASM.end);
	}

	#getTable(pc: number, i: Instruction): void {
		const rb = this.#reg(i.b);
		const rc = this.#reg(i.c);
		const body = this.#body;
		const index = this.#i64[0] ?? 0;
		this.#tag(rc);
		body.byte(WASM.i32Const).s32(T_INT).byte(WASM.i32Eq);
		this.#if();
		this.#int(rc);
		body.byte(WASM.i64Const).s64(1n).byte(WASM.i64Sub)
			.set(index);
		this.#arrayGet(this.#reg(i.a), rb, index, pc, () => {
			body.get(STATE);
			this.#address(this.#reg(i.a));
			this.#address(rb);
			this.#address(rc);
			this.#call('gettable');
		});
		this.#else();
		body.get(STATE);
		this.#address(this.#reg(i.a));
		this.#address(rb);
		this.#address(rc);
		this.#call('gettable');
		this.#bailIfZero(pc);
		this.#end();
	}

	#getI(pc: number, i: Instruction): void {
		const body = this.#body;
		const index = this.#i64[0] ?? 0;
		const rb = this.#reg(i.b);
		body.byte(WASM.i64Const).s64(BigInt(i.c - 1)).set(index);
		this.#arrayGet(this.#reg(i.a), rb, index, pc, () => {
			body.get(STATE);
			this.#address(this.#reg(i.a));
			this.#address(rb);
			body.byte(WASM.i64Const).s64(BigInt(i.c));
			this.#call('geti');
		});
	}

	// ra := t[index + 1] from the array part when it's there, else the helper 'slow' leaves (or the interpreter)
	#arrayGet(ra: Ref, table: Ref, index: number, pc: number, slow: () => void): void {
		const body = this.#body;
		const pointer = this.#i32[0] ?? 0;
		const array = this.#i32[3] ?? 0;
		const tag = this.#i32[2] ?? 0;
		this.#arrayCheck(table, index);
		this.#if();
		body.get(pointer).byte(WASM.i32Load).u32(2)
			.u32(T_ARRAY)
			.set(array);
		body.get(array).get(index).byte(WASM.i32WrapI64)
			.byte(WASM.i32Add)
			.byte(WASM.i32Load8U)
			.u32(0)
			.u32(4)
			.set(tag);
		body.get(tag).byte(WASM.i32Const).s32(0x0F)
			.byte(WASM.i32And);
		this.#if();
		// the value, from array - 8 * (index + 1)
		body.get(ra.local);
		this.#valueAddress(array, index);
		body.byte(WASM.i64Load).u32(3).u32(0);
		body.byte(WASM.i64Store).u32(3).u32(ra.offset);
		body.get(ra.local).get(tag).byte(WASM.i32Store8)
			.u32(0)
			.u32(ra.offset + TAG);
		this.#else();
		slow();
		this.#bailIfZero(pc);
		this.#end();
		this.#else();
		slow();
		this.#bailIfZero(pc);
		this.#end();
	}

	// The address of the array part's value for the 0-based index: values go down from the array pointer
	#valueAddress(array: number, index: number): void {
		this.#body.get(array).get(index).byte(WASM.i32WrapI64)
			.byte(WASM.i32Const)
			.s32(3)
			.byte(WASM.i32Shl)
			.byte(WASM.i32Sub)
			.byte(WASM.i32Const)
			.s32(8)
			.byte(WASM.i32Sub);
	}

	// Leaves 1 when 'table' holds a table whose array part has the 0-based i64 'index', with the table in this.#i32[0]
	#arrayCheck(table: Ref, index: number): void {
		const body = this.#body;
		const pointer = this.#i32[0] ?? 0;
		this.#tag(table);
		body.byte(WASM.i32Const).s32(T_TABLE).byte(WASM.i32Eq);
		body.byte(WASM.if, I32);
		this.#pointer(table);
		body.set(pointer);
		body.get(index).get(pointer).byte(WASM.i32Load)
			.u32(2)
			.u32(T_ASIZE)
			.byte(WASM.i64ExtendI32U)
			.byte(WASM.i64LtU);
		body.byte(WASM.else).byte(WASM.i32Const).s32(0)
			.byte(WASM.end);
	}

	#setTable(pc: number, table: Ref, key: Ref, value: Ref): void {
		const body = this.#body;
		const index = this.#i64[0] ?? 0;
		const slow = () => {
			body.get(STATE).get(CI);
			this.#savedpc(pc);
			this.#address(table);
			this.#address(key);
			this.#address(value);
			this.#call('settable');
		};
		this.#tag(key);
		body.byte(WASM.i32Const).s32(T_INT).byte(WASM.i32Eq);
		this.#if();
		this.#int(key);
		body.byte(WASM.i64Const).s64(1n).byte(WASM.i64Sub)
			.set(index);
		this.#arraySet(table, index, value, pc, slow);
		this.#else();
		slow();
		this.#bailIfZero(pc);
		this.#end();
	}

	#setI(pc: number, table: Ref, key: number, value: Ref): void {
		const body = this.#body;
		const index = this.#i64[0] ?? 0;
		body.byte(WASM.i64Const).s64(BigInt(key - 1)).set(index);
		this.#arraySet(table, index, value, pc, () => {
			body.get(STATE).get(CI);
			this.#savedpc(pc);
			this.#address(table);
			body.byte(WASM.i64Const).s64(BigInt(key));
			this.#address(value);
			this.#call('seti');
		});
	}

	// t[index + 1] := value in the array part, when the slot is there and has a value or the table no metatable
	#arraySet(table: Ref, index: number, value: Ref, pc: number, slow: () => void): void {
		const body = this.#body;
		const pointer = this.#i32[0] ?? 0;
		const array = this.#i32[3] ?? 0;
		const tagAddress = this.#i32[2] ?? 0;
		this.#arrayCheck(table, index);
		this.#if();
		body.get(pointer).byte(WASM.i32Load).u32(2)
			.u32(T_ARRAY)
			.set(array);
		body.get(array).get(index).byte(WASM.i32WrapI64)
			.byte(WASM.i32Add)
			.byte(WASM.i32Const)
			.s32(4)
			.byte(WASM.i32Add)
			.set(tagAddress);
		body.get(tagAddress).byte(WASM.i32Load8U).u32(0)
			.u32(0)
			.byte(WASM.i32Const)
			.s32(0x0F)
			.byte(WASM.i32And);
		body.get(pointer).byte(WASM.i32Load).u32(2)
			.u32(T_METATABLE)
			.byte(WASM.i32Eqz)
			.byte(WASM.i32Or);
		this.#if();
		body.get(tagAddress);
		this.#tag(value);
		body.byte(WASM.i32Store8).u32(0).u32(0);
		this.#valueAddress(array, index);
		this.#int(value);
		body.byte(WASM.i64Store).u32(3).u32(0);
		this.#barrierBack(pointer, value);
		this.#else();
		slow();
		this.#bailIfZero(pc);
		this.#end();
		this.#else();
		slow();
		this.#bailIfZero(pc);
		this.#end();
	}

	// ra := table[K[key]], a short string, from the hash part when the key has a value there
	#getField(pc: number, ra: Ref, table: Ref, key: number): void {
		const body = this.#body;
		const node = this.#i32[3] ?? 0;
		const slow = () => {
			body.get(STATE);
			this.#address(ra);
			this.#address(table);
			this.#pointer(this.#constant(key));
			this.#call('getfield');
			this.#bailIfZero(pc);
		};
		this.#findField(table, key);
		this.#if();
		this.#copy(ra, { local: node, offset: 0 });
		this.#else();
		slow();
		this.#end();
	}

	#setField(pc: number, table: Ref, key: number, value: Ref): void {
		const body = this.#body;
		const node = this.#i32[3] ?? 0;
		// luaH_psetshortstr's fast case: the key has a value, so neither __newindex nor a new key can apply
		this.#findField(table, key);
		this.#if();
		this.#copy({ local: node, offset: 0 }, value);
		this.#barrierBack(this.#i32[0] ?? 0, value);
		this.#else();
		body.get(STATE).get(CI);
		this.#savedpc(pc);
		this.#address(table);
		this.#address(this.#constant(key));
		this.#address(value);
		this.#call('setfield');
		this.#bailIfZero(pc);
		this.#end();
	}

	/**
	 * Finds the node of the table in 'table' whose key is the short string K[key], as luaH_getshortstr does, and leaves
	 * 1 when it has a value: the node in this.#i32[3] and the table in this.#i32[0].
	 */
	#findField(table: Ref, key: number): void {
		const body = this.#body;
		const pointer = this.#i32[0] ?? 0;
		const string = this.#i32[2] ?? 0;
		const node = this.#i32[3] ?? 0;
		this.#tag(table);
		body.byte(WASM.i32Const).s32(T_TABLE).byte(WASM.i32Eq);
		body.byte(WASM.if, I32);
		this.#pointer(table);
		body.set(pointer);
		this.#pointer(this.#constant(key));
		body.set(string);
		// node + 24 * (hash & (2^lsizenode - 1))
		body.get(pointer).byte(WASM.i32Load).u32(2)
			.u32(T_NODE);
		body.get(string).byte(WASM.i32Load).u32(2)
			.u32(TS_HASH);
		body.byte(WASM.i32Const).s32(1).get(pointer)
			.byte(WASM.i32Load8U)
			.u32(0)
			.u32(T_LSIZENODE)
			.byte(WASM.i32Shl)
			.byte(WASM.i32Const)
			.s32(1)
			.byte(WASM.i32Sub)
			.byte(WASM.i32And);
		body.byte(WASM.i32Const).s32(NODE_SIZE).byte(WASM.i32Mul)
			.byte(WASM.i32Add)
			.set(node);
		body.byte(WASM.block, I32, WASM.loop, VOID);
		// the key's node: 1 when its value isn't empty
		body.get(node).byte(WASM.i32Load8U).u32(0)
			.u32(NODE_KEY_TAG)
			.byte(WASM.i32Const)
			.s32(T_SHORT)
			.byte(WASM.i32Eq);
		body.get(node).byte(WASM.i32Load).u32(2)
			.u32(NODE_KEY)
			.get(string)
			.byte(WASM.i32Eq)
			.byte(WASM.i32And);
		body.byte(WASM.if, VOID);
		body.get(node).byte(WASM.i32Load8U).u32(0)
			.u32(TAG)
			.byte(WASM.i32Const)
			.s32(0x0F)
			.byte(WASM.i32And)
			.byte(WASM.br)
			.u32(2);
		body.byte(WASM.end);
		// else the next in the chain, or 0 at its end
		body.byte(WASM.i32Const).s32(0);
		body.get(node).byte(WASM.i32Load).u32(2)
			.u32(NODE_NEXT)
			.byte(WASM.i32Eqz)
			.byte(WASM.brIf)
			.u32(1);
		body.byte(WASM.drop);
		body.get(node).get(node).byte(WASM.i32Load)
			.u32(2)
			.u32(NODE_NEXT)
			.byte(WASM.i32Const)
			.s32(NODE_SIZE)
			.byte(WASM.i32Mul)
			.byte(WASM.i32Add)
			.set(node);
		body.byte(WASM.br).u32(0);
		body.byte(WASM.end, WASM.unreachable, WASM.end);
		body.byte(WASM.else).byte(WASM.i32Const).s32(0)
			.byte(WASM.end);
	}

	#newTable(pc: number, i: Instruction): void {
		const body = this.#body;
		const word = this.#code[pc] ?? 0;
		// NEWTABLE A vB vC k: vB is log2(hash size) + 1, vC the array size, with EXTRAARG's Ax * 1024 added when k
		const vb = (word >>> 16) & 0x3F;
		const vc = word >>> 22;
		const hash = vb > 0 ? 2 ** (vb - 1) : 0;
		const array = vc + (i.k ? ((this.#code[pc + 1] ?? 0) >>> 7) * 1024 : 0);
		body.get(STATE).get(CI);
		this.#savedpc(pc + 1);
		this.#address(this.#reg(i.a));
		body.byte(WASM.i32Const).s32(hash).byte(WASM.i32Const)
			.s32(array);
		this.#call('newtable');
		this.#reloadBase();
	}

	#len(pc: number, ra: Ref, rb: Ref): void {
		const body = this.#body;
		const tag = this.#i32[2] ?? 0;
		const table = this.#i32[0] ?? 0;
		const hint = this.#i32[1] ?? 0;
		const array = this.#i32[3] ?? 0;
		const length = this.#i64[0] ?? 0;
		const slow = () => {
			body.get(STATE);
			this.#address(ra);
			this.#address(rb);
			this.#call('len');
			this.#bailIfZero(pc);
		};
		this.#tag(rb);
		body.set(tag);
		body.get(tag).byte(WASM.i32Const).s32(T_TABLE)
			.byte(WASM.i32Eq);
		this.#if();
		this.#pointer(rb);
		body.set(table);
		// Checks Lua 5.5's lenhint at array[0] for a border at hint or hint + 1, covering t[#t + 1] = v without calling luaH_getn
		body.get(table).byte(WASM.i32Load).u32(2)
			.u32(T_METATABLE)
			.byte(WASM.i32Eqz);
		body.get(table).byte(WASM.i32Load).u32(2)
			.u32(T_ASIZE)
			.byte(WASM.i32Const)
			.s32(2)
			.byte(WASM.i32LtU)
			.byte(WASM.i32Eqz)
			.byte(WASM.i32And);
		this.#if();
		body.get(table).byte(WASM.i32Load).u32(2)
			.u32(T_ARRAY)
			.set(array);
		body.get(array).byte(WASM.i32Load).u32(2)
			.u32(0)
			.set(hint);
		// 1 <= hint <= asize - 2 keeps 0-based indices hint - 1, hint and hint + 1 inside the array part
		body.get(hint).byte(WASM.i32Eqz).byte(WASM.i32Eqz);
		body.get(hint).get(table).byte(WASM.i32Load)
			.u32(2)
			.u32(T_ASIZE)
			.byte(WASM.i32Const)
			.s32(1)
			.byte(WASM.i32Sub)
			.byte(WASM.i32LtU)
			.byte(WASM.i32And);
		this.#if();
		// t[hint] ~= nil and t[hint + 1] == nil: border is hint
		body.get(array).get(hint).byte(WASM.i32Add)
			.byte(WASM.i32Load8U)
			.u32(0)
			.u32(4)
			.byte(WASM.i32Const)
			.s32(0x0F)
			.byte(WASM.i32And)
			.byte(WASM.i32Eqz);
		body.get(array).get(hint).byte(WASM.i32Add)
			.byte(WASM.i32Load8U)
			.u32(0)
			.u32(3)
			.byte(WASM.i32Const)
			.s32(0x0F)
			.byte(WASM.i32And)
			.byte(WASM.i32Eqz)
			.byte(WASM.i32Eqz)
			.byte(WASM.i32And);
		this.#if();
		this.#store(ra, I64, T_INT, () => body.get(hint).byte(WASM.i64ExtendI32U));
		this.#else();
		// t[hint + 1] ~= nil and t[hint + 2] == nil: border is hint + 1, update lenhint
		body.get(array).get(hint).byte(WASM.i32Add)
			.byte(WASM.i32Load8U)
			.u32(0)
			.u32(4)
			.byte(WASM.i32Const)
			.s32(0x0F)
			.byte(WASM.i32And)
			.byte(WASM.i32Eqz)
			.byte(WASM.i32Eqz);
		body.get(array).get(hint).byte(WASM.i32Add)
			.byte(WASM.i32Load8U)
			.u32(0)
			.u32(5)
			.byte(WASM.i32Const)
			.s32(0x0F)
			.byte(WASM.i32And)
			.byte(WASM.i32Eqz)
			.byte(WASM.i32And);
		this.#if();
		body.get(hint).byte(WASM.i32Const).s32(1)
			.byte(WASM.i32Add)
			.set(hint);
		body.get(array).get(hint).byte(WASM.i32Store)
			.u32(2)
			.u32(0);
		this.#store(ra, I64, T_INT, () => body.get(hint).byte(WASM.i64ExtendI32U));
		this.#else();
		slow();
		this.#end();
		this.#end();
		this.#else();
		slow();
		this.#end();
		this.#else();
		slow();
		this.#end();
		this.#else();
		body.get(tag).byte(WASM.i32Const).s32(T_SHORT)
			.byte(WASM.i32Eq);
		this.#if();
		this.#pointer(rb);
		body.byte(WASM.i32Load8S).u32(0).u32(TS_SHRLEN)
			.byte(WASM.i64ExtendI32S)
			.set(length);
		this.#store(ra, I64, T_INT, () => body.get(length));
		this.#else();
		body.get(tag).byte(WASM.i32Const).s32(T_LONG)
			.byte(WASM.i32Eq);
		this.#if();
		this.#pointer(rb);
		body.byte(WASM.i32Load).u32(2).u32(TS_LNGLEN)
			.byte(WASM.i64ExtendI32U)
			.set(length);
		this.#store(ra, I64, T_INT, () => body.get(length));
		this.#else();
		slow();
		this.#end();
		this.#end();
		this.#end();
	}

	// Leaves 1 when the value is nil or false
	#falsy(ref: Ref): void {
		const body = this.#body;
		const tag = this.#i32[2] ?? 0;
		this.#tag(ref);
		body.set(tag);
		body.get(tag).byte(WASM.i32Const).s32(0x0F)
			.byte(WASM.i32And)
			.byte(WASM.i32Eqz);
		body.get(tag).byte(WASM.i32Const).s32(T_FALSE)
			.byte(WASM.i32Eq)
			.byte(WASM.i32Or);
	}

	#callInstruction(pc: number, i: Instruction): void {
		const body = this.#body;
		body.get(STATE).get(CI);
		this.#savedpc(pc);
		this.#address(this.#reg(i.a));
		body.byte(WASM.i32Const).s32(i.b).byte(WASM.i32Const)
			.s32(i.c - 1);
		this.#call('call');
		// a yield, or a Lua function's call for the interpreter to start, leaves the code
		const result = this.#i32[2] ?? 0;
		body.set(result);
		body.get(result).byte(WASM.i32Const).s32(0)
			.byte(WASM.i32LtS);
		body.byte(WASM.if, VOID);
		body.get(result).byte(WASM.return);
		body.byte(WASM.end);
		this.#reloadBase();
		// a hook the call set (debug.sethook) is the interpreter's to run
		body.get(CI).byte(WASM.i32Load).u32(2)
			.u32(CI_TRAP);
		body.byte(WASM.if, VOID);
		this.#bail(pc + 1);
		body.byte(WASM.end);
	}

	#forLoop(pc: number, i: Instruction): void {
		const body = this.#body;
		const ra = this.#reg(i.a);
		const count = this.#i64[0] ?? 0;
		const target = pc + 1 - i.bx;
		this.#tag(this.#reg(i.a + 1));
		body.byte(WASM.i32Const).s32(T_INT).byte(WASM.i32Eq);
		this.#if();
		this.#int(ra);
		body.set(count);
		body.get(count).byte(WASM.i64Eqz).byte(WASM.i32Eqz);
		this.#if();
		body.get(ra.local).get(count).byte(WASM.i64Const)
			.s64(1n)
			.byte(WASM.i64Sub)
			.byte(WASM.i64Store)
			.u32(3)
			.u32(ra.offset);
		const index = this.#reg(i.a + 2);
		body.get(index.local);
		this.#int(index);
		this.#int(this.#reg(i.a + 1));
		body.byte(WASM.i64Add).byte(WASM.i64Store).u32(3)
			.u32(index.offset);
		this.#goto(target);
		this.#end();
		this.#else();
		body.get(STATE);
		this.#address(ra);
		this.#call('floatforloop');
		this.#if();
		this.#goto(target);
		this.#end();
		this.#end();
	}

	// Leaves the i32 1 when both refs hold numbers, converting them to f64 in this.#f64
	#bothFloats(left: Ref, right: Ref | number): void {
		const body = this.#body;
		const [fa = 0, fb = 0] = this.#f64;
		const ok = this.#i32[1] ?? 0;
		body.byte(WASM.i32Const).s32(1).set(ok);
		for (const [ref, local] of [[left, fa], [right, fb]] as const) {
			if (typeof ref === 'number') {
				body.byte(WASM.f64Const).f64(ref).set(local);
				continue;
			}
			const tag = this.#i32[2] ?? 0;
			this.#tag(ref);
			body.set(tag);
			body.get(tag).byte(WASM.i32Const).s32(T_FLOAT)
				.byte(WASM.i32Eq);
			body.byte(WASM.if, VOID);
			this.#float(ref);
			body.set(local);
			body.byte(WASM.else);
			body.get(tag).byte(WASM.i32Const).s32(T_INT)
				.byte(WASM.i32Eq);
			body.byte(WASM.if, VOID);
			this.#int(ref);
			body.byte(WASM.f64ConvertI64S).set(local);
			body.byte(WASM.else);
			body.byte(WASM.i32Const).s32(0).set(ok);
			body.byte(WASM.end, WASM.end);
		}
		body.get(ok);
	}

	// An arithmetic instruction, whose MMBIN follows: the interpreter runs it again (and then the MMBIN) for anything
	// but numbers. 'right' is a register or a constant.
	#arith(pc: number, ra: Ref, op: number, left: Ref, right: Ref | { int?: bigint; float: number; }): void {
		const body = this.#body;
		const arith = ARITH[op] ?? {};
		const [xa = 0, xb = 0] = this.#i64;
		const [fa = 0, fb = 0] = this.#f64;
		const constant = 'float' in right ? right : undefined;
		const rightRef = 'local' in right ? right : undefined;
		body.byte(WASM.block, VOID);
		if (arith.int && (rightRef || constant?.int !== undefined)) {
			// both integers
			this.#tag(left);
			body.byte(WASM.i32Const).s32(T_INT).byte(WASM.i32Eq);
			if (rightRef) {
				this.#tag(rightRef);
				body.byte(WASM.i32Const).s32(T_INT).byte(WASM.i32Eq)
					.byte(WASM.i32And);
			}
			body.byte(WASM.if, VOID);
			this.#int(left);
			body.set(xa);
			if (rightRef) {
				this.#int(rightRef);
			} else {
				body.byte(WASM.i64Const).s64(constant?.int ?? 0n);
			}
			body.set(xb);
			this.#intOp(pc, arith.int, xa, xb);
			this.#store(ra, I64, T_INT, () => body.get(xa));
			body.byte(WASM.br).u32(1).byte(WASM.end);
		}
		if (arith.float) {
			this.#bothFloats(left, rightRef ?? constant?.float ?? 0);
			body.byte(WASM.if, VOID);
			this.#floatOp(arith.float, fa, fb);
			this.#store(ra, F64, T_FLOAT, () => body.get(fa));
			body.byte(WASM.br).u32(1).byte(WASM.end);
		}
		this.#bail(pc);
		body.byte(WASM.end);
	}

	// xa := xa op xb, for integers, giving the instruction to the interpreter to raise division by zero
	#intOp(pc: number, op: IntOp, xa: number, xb: number): void {
		const body = this.#body;
		const simple = INT_WASM[op];
		if (simple !== undefined) {
			body.get(xa).get(xb).byte(simple)
				.set(xa);
			return;
		}
		switch (op) {
			case 'mod':
			case 'idiv': {
				body.get(xb).byte(WASM.i64Eqz);
				body.byte(WASM.if, VOID);
				this.#bail(pc);
				body.byte(WASM.end);
				// m % -1 is 0 and m // -1 is -m, which wasm would trap on for the smallest integer
				body.get(xb).byte(WASM.i64Const).s64(-1n)
					.byte(WASM.i64Eq);
				body.byte(WASM.if, VOID);
				if (op === 'mod') {
					body.byte(WASM.i64Const).s64(0n).set(xa);
				} else {
					body.byte(WASM.i64Const).s64(0n).get(xa)
						.byte(WASM.i64Sub)
						.set(xa);
				}
				body.byte(WASM.else);
				if (op === 'mod') {
					// r = m % n; if (r != 0 && (r ^ n) < 0) r += n
					const remainder = this.#i64[2] ?? 0;
					body.get(xa).get(xb).byte(WASM.i64RemS)
						.set(remainder);
					body.get(remainder).byte(WASM.i64Eqz).byte(WASM.i32Eqz);
					body.get(remainder).get(xb).byte(WASM.i64Xor)
						.byte(WASM.i64Const)
						.s64(0n)
						.byte(WASM.i64LtS)
						.byte(WASM.i32And);
					body.byte(WASM.if, VOID);
					body.get(remainder).get(xb).byte(WASM.i64Add)
						.set(remainder);
					body.byte(WASM.end);
					body.get(remainder).set(xa);
				} else {
					// q = m / n; if ((m ^ n) < 0 && m % n != 0) q -= 1
					const quotient = this.#i64[2] ?? 0;
					body.get(xa).get(xb).byte(WASM.i64DivS)
						.set(quotient);
					body.get(xa).get(xb).byte(WASM.i64Xor)
						.byte(WASM.i64Const)
						.s64(0n)
						.byte(WASM.i64LtS);
					body.get(xa).get(xb).byte(WASM.i64RemS)
						.byte(WASM.i64Eqz)
						.byte(WASM.i32Eqz)
						.byte(WASM.i32And);
					body.byte(WASM.if, VOID);
					body.get(quotient).byte(WASM.i64Const).s64(1n)
						.byte(WASM.i64Sub)
						.set(quotient);
					body.byte(WASM.end);
					body.get(quotient).set(xa);
				}
				body.byte(WASM.end);
				break;
			}
			case 'shl': {
				this.#shiftLeft(xa, xb);
				break;
			}
			case 'shr': {
				body.byte(WASM.i64Const).s64(0n).get(xb)
					.byte(WASM.i64Sub)
					.set(xb);
				this.#shiftLeft(xa, xb);
				break;
			}
			default: {
				throw new Error(`no integer ${op}`);
			}
		}
	}

	// xa := luaV_shiftl(xa, xb): left for positive xb, logical right for negative, 0 past 63
	#shiftLeft(xa: number, xb: number): void {
		const body = this.#body;
		body.get(xb).byte(WASM.i64Const).s64(0n)
			.byte(WASM.i64LtS);
		body.byte(WASM.if, VOID);
		body.get(xb).byte(WASM.i64Const).s64(-64n)
			.byte(WASM.i64LeS);
		body.byte(WASM.if, VOID);
		body.byte(WASM.i64Const).s64(0n).set(xa);
		body.byte(WASM.else);
		body.get(xa).byte(WASM.i64Const).s64(0n)
			.get(xb)
			.byte(WASM.i64Sub)
			.byte(WASM.i64ShrU)
			.set(xa);
		body.byte(WASM.end);
		body.byte(WASM.else);
		body.get(xb).byte(WASM.i64Const).s64(64n)
			.byte(WASM.i64GeS);
		body.byte(WASM.if, VOID);
		body.byte(WASM.i64Const).s64(0n).set(xa);
		body.byte(WASM.else);
		body.get(xa).get(xb).byte(WASM.i64Shl)
			.set(xa);
		body.byte(WASM.end);
		body.byte(WASM.end);
	}

	// fa := fa op fb
	#floatOp(op: FloatOp, fa: number, fb: number): void {
		const body = this.#body;
		const simple = FLOAT_WASM[op];
		if (simple !== undefined) {
			body.get(fa).get(fb).byte(simple)
				.set(fa);
			return;
		}
		switch (op) {
			case 'idiv': {
				body.get(fa).get(fb).byte(WASM.f64Div)
					.byte(WASM.f64Floor)
					.set(fa);
				break;
			}
			case 'mod': {
				body.get(fa).get(fb).byte(WASM.call)
					.u32(this.module.imported('fmod'))
					.set(fa);
				break;
			}
			case 'pow': {
				body.get(fa).get(fb).byte(WASM.call)
					.u32(this.module.imported('pow'))
					.set(fa);
				break;
			}
			default: {
				throw new Error(`no float ${op}`);
			}
		}
	}

	#shiftImmediate(pc: number, i: Instruction): void {
		const body = this.#body;
		const [xa = 0, xb = 0] = this.#i64;
		const rb = this.#reg(i.b);
		this.#tag(rb);
		body.byte(WASM.i32Const).s32(T_INT).byte(WASM.i32Ne);
		body.byte(WASM.if, VOID);
		this.#bail(pc);
		body.byte(WASM.end);
		if (i.op === OP.SHRI) {
			// R[B] >> sC is luaV_shiftl(R[B], -sC)
			this.#int(rb);
			body.set(xa).byte(WASM.i64Const).s64(BigInt(-i.sc))
				.set(xb);
		} else {
			// sC << R[B] is luaV_shiftl(sC, R[B])
			body.byte(WASM.i64Const).s64(BigInt(i.sc)).set(xa);
			this.#int(rb);
			body.set(xb);
		}
		this.#shiftLeft(xa, xb);
		this.#store(this.#reg(i.a), I64, T_INT, () => body.get(xa));
	}

	#unm(pc: number, ra: Ref, rb: Ref): void {
		const body = this.#body;
		const tag = this.#i32[2] ?? 0;
		const value = this.#i64[0] ?? 0;
		const float = this.#f64[0] ?? 0;
		this.#tag(rb);
		body.set(tag);
		body.get(tag).byte(WASM.i32Const).s32(T_INT)
			.byte(WASM.i32Eq);
		this.#if();
		body.byte(WASM.i64Const).s64(0n);
		this.#int(rb);
		body.byte(WASM.i64Sub).set(value);
		this.#store(ra, I64, T_INT, () => body.get(value));
		this.#else();
		body.get(tag).byte(WASM.i32Const).s32(T_FLOAT)
			.byte(WASM.i32Eq);
		this.#if();
		this.#float(rb);
		body.byte(WASM.f64Neg).set(float);
		this.#store(ra, F64, T_FLOAT, () => body.get(float));
		this.#else();
		this.#bail(pc);
		this.#end();
		this.#end();
	}

	// EQ, LT and LE between registers: numbers inline, the rest by the helpers, metamethods by the interpreter
	#compare(pc: number, i: Instruction): void {
		const body = this.#body;
		const left = this.#reg(i.a);
		const right = this.#reg(i.b);
		const cond = this.#i32[1] ?? 0;
		const [ta = 0, tb = 0] = [this.#i32[2] ?? 0, this.#i32[3] ?? 0];
		const [intOp, floatOp] = i.op === OP.EQ ? [WASM.i64Eq, WASM.f64Eq] : (i.op === OP.LT ? [WASM.i64LtS, WASM.f64Lt] : [WASM.i64LeS, WASM.f64Le]);
		this.#tag(left);
		body.set(ta);
		this.#tag(right);
		body.set(tb);
		body.get(ta).byte(WASM.i32Const).s32(T_INT)
			.byte(WASM.i32Eq)
			.get(tb)
			.byte(WASM.i32Const)
			.s32(T_INT)
			.byte(WASM.i32Eq)
			.byte(WASM.i32And);
		this.#if();
		this.#int(left);
		this.#int(right);
		body.byte(intOp).set(cond);
		this.#else();
		body.get(ta).byte(WASM.i32Const).s32(T_FLOAT)
			.byte(WASM.i32Eq)
			.get(tb)
			.byte(WASM.i32Const)
			.s32(T_FLOAT)
			.byte(WASM.i32Eq)
			.byte(WASM.i32And);
		this.#if();
		this.#float(left);
		this.#float(right);
		body.byte(floatOp).set(cond);
		this.#else();
		body.get(STATE);
		this.#address(left);
		this.#address(right);
		if (i.op === OP.EQ) {
			this.#call('eq');
		} else {
			body.byte(WASM.i32Const).s32(i.op === OP.LE ? 1 : 0);
			this.#call('lt');
		}
		body.set(cond);
		body.get(cond).byte(WASM.i32Const).s32(2)
			.byte(WASM.i32Eq);
		body.byte(WASM.if, VOID);
		this.#bail(pc);
		body.byte(WASM.end);
		this.#end();
		this.#end();
		body.get(cond);
		this.#condJump(pc, i.k, branchTarget(this.#code, pc, i) ?? 0);
	}

	// Leaves R[A] == K[B] (raw equality, as constants have no metamethods)
	#eqK(i: Instruction): void {
		const body = this.#body;
		const ra = this.#reg(i.a);
		const constant = this.proto.constants[i.b];
		const tag = this.#i32[2] ?? 0;
		switch (constant?.type) {
			case 'nil': {
				this.#tag(ra);
				body.byte(WASM.i32Const).s32(T_NIL).byte(WASM.i32Eq);
				return;
			}
			case 'boolean': {
				this.#tag(ra);
				body.byte(WASM.i32Const).s32(constant.value ? T_TRUE : T_FALSE).byte(WASM.i32Eq);
				return;
			}
			case 'integer': {
				// an integer equals a float that's the same whole number; the helper decides for a float register
				this.#tag(ra);
				body.set(tag);
				body.get(tag).byte(WASM.i32Const).s32(T_INT)
					.byte(WASM.i32Eq);
				body.byte(WASM.if, I32);
				this.#int(ra);
				body.byte(WASM.i64Const).s64(constant.value).byte(WASM.i64Eq);
				body.byte(WASM.else);
				this.#eqHelper(ra, this.#constant(i.b), tag, T_FLOAT);
				body.byte(WASM.end);
				return;
			}
			case 'float': {
				this.#tag(ra);
				body.set(tag);
				body.get(tag).byte(WASM.i32Const).s32(T_FLOAT)
					.byte(WASM.i32Eq);
				body.byte(WASM.if, I32);
				this.#float(ra);
				body.byte(WASM.f64Const).f64(constant.value).byte(WASM.f64Eq);
				body.byte(WASM.else);
				this.#eqHelper(ra, this.#constant(i.b), tag, T_INT);
				body.byte(WASM.end);
				return;
			}
			default: {
				// strings: short ones are equal when they're the same object, long ones the helper compares
				const constant = this.#constant(i.b);
				this.#tag(ra);
				body.set(tag);
				body.get(tag).byte(WASM.i32Const).s32(T_SHORT)
					.byte(WASM.i32Eq);
				body.byte(WASM.if, I32);
				this.#pointer(ra);
				this.#pointer(constant);
				body.byte(WASM.i32Eq);
				body.byte(WASM.else);
				this.#eqHelper(ra, constant, tag, T_LONG);
				body.byte(WASM.end);
			}
		}
	}

	// Leaves the helper's raw equality of ra and k when ra's tag is 'when', else 0
	#eqHelper(ra: Ref, constant: Ref, tag: number, when: number): void {
		const body = this.#body;
		body.get(tag).byte(WASM.i32Const).s32(when)
			.byte(WASM.i32Eq);
		body.byte(WASM.if, I32);
		body.get(STATE);
		this.#address(ra);
		this.#address(constant);
		this.#call('eq');
		body.byte(WASM.else).byte(WASM.i32Const).s32(0)
			.byte(WASM.end);
	}

	#compareImmediate(pc: number, i: Instruction): void {
		const body = this.#body;
		const ra = this.#reg(i.a);
		const tag = this.#i32[2] ?? 0;
		const ops: Record<number, [number, number]> = {
			[OP.EQI]: [WASM.i64Eq, WASM.f64Eq],
			[OP.LTI]: [WASM.i64LtS, WASM.f64Lt],
			[OP.LEI]: [WASM.i64LeS, WASM.f64Le],
			[OP.GTI]: [WASM.i64GtS, WASM.f64Gt],
			[OP.GEI]: [WASM.i64GeS, WASM.f64Ge],
		};
		const [intOp = 0, floatOp = 0] = ops[i.op] ?? [];
		this.#tag(ra);
		body.set(tag);
		body.get(tag).byte(WASM.i32Const).s32(T_INT)
			.byte(WASM.i32Eq);
		body.byte(WASM.if, I32);
		this.#int(ra);
		body.byte(WASM.i64Const).s64(BigInt(i.sb)).byte(intOp);
		body.byte(WASM.else);
		body.get(tag).byte(WASM.i32Const).s32(T_FLOAT)
			.byte(WASM.i32Eq);
		body.byte(WASM.if, I32);
		this.#float(ra);
		body.byte(WASM.f64Const).f64(i.sb).byte(floatOp);
		body.byte(WASM.else);
		if (i.op === OP.EQI) {
			// other types can't equal a number
			body.byte(WASM.i32Const).s32(0);
		} else {
			// order metamethods are the interpreter's
			this.#bail(pc);
		}
		body.byte(WASM.end, WASM.end);
		this.#condJump(pc, i.k, branchTarget(this.#code, pc, i) ?? 0);
	}

	compile(): FunctionBody {
		const body = this.#body;
		const count = this.#leaders.length;
		// base, the closure, its constants and its code
		body.get(CI).byte(WASM.i32Load).u32(2)
			.u32(0)
			.byte(WASM.i32Const)
			.s32(SLOT)
			.byte(WASM.i32Add)
			.set(BASE);
		body.get(CI).byte(WASM.i32Load).u32(2)
			.u32(0)
			.byte(WASM.i32Load)
			.u32(2)
			.u32(0);
		this.#cl();
		body.byte(WASM.loop, VOID);
		for (let index = count - 1; index >= 0; index--) {
			body.byte(WASM.block, VOID);
		}
		body.byte(WASM.block, VOID);
		body.get(PC).byte(WASM.brTable).u32(this.#code.length);
		for (let pc = 0; pc < this.#code.length; pc++) {
			const index = this.#blockAt.get(pc);
			body.u32(index === undefined ? 0 : index + 1);
		}
		body.u32(0);
		body.byte(WASM.end).get(PC).byte(WASM.return);
		for (let index = 0; index < count; index++) {
			body.byte(WASM.end);
			this.#block = index;
			this.#depth = 0;
			this.#ended = false;
			const start = this.#leaders[index] ?? 0;
			const stop = this.#leaders[index + 1] ?? this.#code.length;
			let pc = start;
			while (pc < stop && !this.#ended) {
				pc = this.#instruction(pc);
			}
			if (!this.#ended && stop >= this.#code.length) {
				this.#bail(pc);
			}
		}
		body.byte(WASM.end, WASM.unreachable);
		return body;
	}
}

/** Compiles the functions with loops in the given modules into 'module', adding their indices to 'table'. */
export function compileBaseline(chunks: Map<string, Proto>, module: BaselineModule, table: number[], skip: Set<Proto>): BaselineInfo[] {
	const type: FuncType = { params: [I32, I32, I32], results: [I32] };
	const infos: BaselineInfo[] = [];
	for (const [name, main] of chunks) {
		for (const node of protoNodes(main)) {
			// a main chunk runs once, when its module loads, which the build's snapshot usually does
			if (node.proto === main || skip.has(node.proto) || !loops(node.proto)) {
				continue;
			}
			const body = new FunctionCompiler(node.proto, module).compile();
			table.push(module.add(type, body));
			infos.push({ module: name, path: node.path, line: node.proto.linedefined, name: functionName(node), slot: table.length - 1 });
		}
	}
	return infos;
}
