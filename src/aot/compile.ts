// Compiles numeric kernels to WebAssembly: each kernel function is specialized for the types of its arguments, with
// unboxed i64 and f64 values, and gets an entry that reads its arguments off the Lua stack.
import { findCandidates, functionName } from './analyze.js';
import { basicBlocks, structure } from './cfg.js';
import { OP, decode } from './opcodes.js';
import {
	Bytes,
	F64,
	FunctionBody,
	I32,
	I64,
	IMPORTED_FUNCTIONS,
	typeKey,
} from './wasm.js';

import type { Candidate, ProtoNode, UpvalueValue } from './analyze.js';
import type { Constant, Proto } from './bytecode.js';
import type { Block, Structure } from './cfg.js';
import type { Instruction } from './opcodes.js';
import type { FuncType, ValType } from './wasm.js';

/** Runtime kinds of values: integer, float, either number (tagged at runtime), boolean, nil. */
type Kind = 'i' | 'f' | 'n' | 'b' | 'z';
/** A register's type: a kind, a known kernel function (fn<id>), nothing yet (bot) or no single type (top). */
type Type = Kind | 'bot' | 'top' | `fn${number}`;
/** What a specialization returns: one value of a kind, no values (void), nothing yet (bot) or no single kind (top). */
type Ret = Kind | 'void' | 'bot' | 'top';

// Lua 5.5 value tags (checked against lobject.h in csrc/aot.c)
const TAG_NIL = 0x00;
const TAG_FALSE = 0x01;
const TAG_TRUE = 0x11;
const TAG_INT = 0x03;
const TAG_FLOAT = 0x13;
const SLOT = 16;

// kernels with more arguments get only all-integer, all-float and mixed specializations
const MAX_EXACT_PARAMS = 3;
// specializations per kernel, past which calls with new argument types fail the caller
const MAX_SPECS = 16;
// the largest stack cost a call is charged (see emit), which keeps it one byte of code
const MAX_COST = 63;

class Unsupported extends Error {}

function isNumber(type: Type | Ret): boolean {
	return ['i', 'f', 'n'].includes(type);
}

function isKind(type: Type): type is Kind {
	return ['i', 'f', 'n', 'b', 'z'].includes(type);
}

// Kinds kept in one wasm local
function isScalar(type: Type | undefined): type is 'i' | 'f' | 'b' {
	return type !== undefined && ['i', 'f', 'b'].includes(type);
}

function join(left: Type, right: Type): Type {
	if (left === right || right === 'bot') {
		return left;
	}
	if (left === 'bot') {
		return right;
	}
	if (isNumber(left) && isNumber(right)) {
		return 'n';
	}
	return 'top';
}

function joinRet(left: Ret, right: Ret): Ret {
	if (left === right || right === 'bot') {
		return left;
	}
	if (left === 'bot') {
		return right;
	}
	if (isNumber(left) && isNumber(right)) {
		return 'n';
	}
	return 'top';
}

function wasmTypes(kind: Kind | Ret): ValType[] {
	switch (kind) {
		case 'i': {
			return [I64];
		}
		case 'f': {
			return [F64];
		}
		case 'b': {
			return [I32];
		}
		case 'n': {
			return [I32, I64, F64];
		}
		default: {
			return [];
		}
	}
}

interface State {
	regs: Type[];
	/** the register after the last result of a call that returned all its results */
	top: number | undefined;
}

function cloneState(state: State): State {
	return { regs: [...state.regs], top: state.top };
}

interface Kernel {
	id: number;
	module: string;
	node: ProtoNode;
	proto: Proto;
	upvalues: Map<number, UpvalueValue>;
	blocks: Block[];
	specs: Spec[];
}

interface Analysis {
	inStates: Map<number, State>;
	successors: Map<number, number[]>;
	ret: Ret;
	callees: Set<Spec>;
}

interface Spec {
	kernel: Kernel;
	params: Kind[];
	ret: Ret;
	failed?: string;
	analysis?: Analysis;
	shape?: Structure;
	index?: number;
}

/** A value an instruction reads: a register or a constant, of a known kind. */
interface Operand {
	type: Type;
	/** pushes an i, f or b value */
	push(): void;
	/** for n values: the float flag, and the value as integer or as float */
	tag(): void;
	int(): void;
	float(): void;
	constant?: bigint | number;
}

interface Edge {
	to: number;
	state: State;
	/** code for the edge, emitted before branching */
	action?: () => void;
}

type Exit =
	| { kind: 'dead'; }
	| { kind: 'return'; }
	| { kind: 'jump'; edge: Edge; }
	| { kind: 'branch'; cond: () => void; taken: Edge; fall: Edge; };

type ArithOp = 'add' | 'sub' | 'mul' | 'mod' | 'pow' | 'div' | 'idiv' | 'band' | 'bor' | 'bxor' | 'shl' | 'shr';

const ARITH: Record<number, ArithOp> = {
	[OP.ADDI]: 'add',
	[OP.ADDK]: 'add',
	[OP.SUBK]: 'sub',
	[OP.MULK]: 'mul',
	[OP.MODK]: 'mod',
	[OP.POWK]: 'pow',
	[OP.DIVK]: 'div',
	[OP.IDIVK]: 'idiv',
	[OP.BANDK]: 'band',
	[OP.BORK]: 'bor',
	[OP.BXORK]: 'bxor',
	[OP.ADD]: 'add',
	[OP.SUB]: 'sub',
	[OP.MUL]: 'mul',
	[OP.MOD]: 'mod',
	[OP.POW]: 'pow',
	[OP.DIV]: 'div',
	[OP.IDIV]: 'idiv',
	[OP.BAND]: 'band',
	[OP.BOR]: 'bor',
	[OP.BXOR]: 'bxor',
	[OP.SHL]: 'shl',
	[OP.SHR]: 'shr',
};

const TWO_63 = 9_223_372_036_854_775_808;
const MAX_INT = (1n << 63n) - 1n;
const MIN_INT = -(1n << 63n);
const TWO_53 = 2 ** 53;

// The integer a float converts to exactly, as luaV_flttointeger with F2Ieq does
function exactInteger(value: number): bigint | undefined {
	// also false for NaN
	if (!(value >= -TWO_63 && value < TWO_63)) {
		return undefined;
	}
	const integer = BigInt(Math.trunc(value));
	return Number(integer) === value ? integer : undefined;
}

/** Wasm instructions used by the generated code. */
const WASM = {
	unreachable: 0x00,
	block: 0x02,
	loop: 0x03,
	if: 0x04,
	else: 0x05,
	try: 0x06,
	catch: 0x07,
	throw: 0x08,
	end: 0x0B,
	br: 0x0C,
	return: 0x0F,
	call: 0x10,
	returnCall: 0x12,
	drop: 0x1A,
	select: 0x1B,
	localGet: 0x20,
	localSet: 0x21,
	localTee: 0x22,
	i64Load: 0x29,
	f64Load: 0x2B,
	i32Load8U: 0x2D,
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
	i64Eqz: 0x50,
	i64Eq: 0x51,
	i64Ne: 0x52,
	i64LtS: 0x53,
	i64GtS: 0x55,
	i64LeS: 0x57,
	i64GeS: 0x59,
	f64Eq: 0x61,
	f64Ne: 0x62,
	f64Lt: 0x63,
	f64Gt: 0x64,
	f64Le: 0x65,
	f64Ge: 0x66,
	i32And: 0x71,
	i32Or: 0x72,
	i32Xor: 0x73,
	i32Shl: 0x74,
	i32Sub: 0x6B,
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
	f64Ceil: 0x9B,
	f64Floor: 0x9C,
	f64Add: 0xA0,
	f64Sub: 0xA1,
	f64Mul: 0xA2,
	f64Div: 0xA3,
	i64TruncF64S: 0xB0,
	f64ConvertI64S: 0xB9,
} as const;

const EMPTY = 0x40;

function abort(body: Bytes, module: Module): void {
	body.byte(WASM.throw).u32(module.interpretTag);
}

// lua_numbertointeger's range check, on the f64 in 'local', leaving an i32
function inIntRange(body: Bytes, local: number): void {
	body.byte(WASM.localGet).u32(local).byte(WASM.f64Const)
		.f64(-TWO_63)
		.byte(WASM.f64Ge);
	body.byte(WASM.localGet).u32(local).byte(WASM.f64Const)
		.f64(TWO_63)
		.byte(WASM.f64Lt)
		.byte(WASM.i32And);
}

// i in [-2^53, 2^53], where it converts to a float exactly (l_intfitsf), on the i64 in 'local'
function fitsFloat(body: Bytes, local: number): void {
	body.byte(WASM.localGet).u32(local).byte(WASM.i64Const)
		.s64(BigInt(TWO_53))
		.byte(WASM.i64Add);
	body.byte(WASM.i64Const).s64(BigInt(TWO_53) * 2n).byte(0x58); // i64.le_u
}

/**
 * Integer/float order comparisons (LTintfloat and friends in lvm.c): compare as floats when the integer converts
 * exactly, else compare the integer with the float rounded the right way, or the float's sign when that's out of range.
 */
function mixedCompare(intFirst: boolean, strict: boolean): (module: Module) => [FuncType, FunctionBody] {
	return () => {
		const body = new FunctionBody(2);
		const [i, float] = intFirst ? [0, 1] : [1, 0];
		const rounded = body.local(F64);
		fitsFloat(body, i);
		body.byte(WASM.if).byte(I32);
		if (intFirst) {
			body.byte(WASM.localGet).u32(i).byte(WASM.f64ConvertI64S)
				.byte(WASM.localGet)
				.u32(float)
				.byte(strict ? WASM.f64Lt : WASM.f64Le);
		} else {
			body.byte(WASM.localGet).u32(float).byte(WASM.localGet)
				.u32(i)
				.byte(WASM.f64ConvertI64S)
				.byte(strict ? WASM.f64Lt : WASM.f64Le);
		}
		body.byte(WASM.else);
		// i < float <=> i < ceil(float); i <= float <=> i <= floor(float); float < i <=> floor(float) < i; float <= i <=> ceil(float) <= i
		const ceil = intFirst === strict;
		body.byte(WASM.localGet).u32(float).byte(ceil ? WASM.f64Ceil : WASM.f64Floor)
			.byte(WASM.localSet)
			.u32(rounded);
		inIntRange(body, rounded);
		body.byte(WASM.if).byte(I32);
		if (intFirst) {
			body.byte(WASM.localGet).u32(i).byte(WASM.localGet)
				.u32(rounded)
				.byte(WASM.i64TruncF64S)
				.byte(strict ? WASM.i64LtS : WASM.i64LeS);
		} else {
			body.byte(WASM.localGet).u32(rounded).byte(WASM.i64TruncF64S)
				.byte(WASM.localGet)
				.u32(i)
				.byte(strict ? WASM.i64LtS : WASM.i64LeS);
		}
		body.byte(WASM.else);
		// out of range (or NaN, which compares false): greater than all integers when positive
		body.byte(WASM.localGet).u32(float).byte(WASM.f64Const)
			.f64(0)
			.byte(intFirst ? WASM.f64Gt : WASM.f64Lt);
		body.byte(WASM.end).byte(WASM.end);
		const params: ValType[] = intFirst ? [I64, F64] : [F64, I64];
		return [{ params, results: [I32] }, body];
	};
}

const HELPERS: Record<string, (module: Module) => [FuncType, FunctionBody]> = {
	// luaV_idiv: floor division, raising an error for division by zero
	idiv: (module) => {
		const body = new FunctionBody(2);
		const quotient = body.local(I64);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Const)
			.s64(1n)
			.byte(WASM.i64Add)
			.byte(WASM.i64Const)
			.s64(1n)
			.byte(0x58); // le_u
		body.byte(WASM.if).byte(EMPTY);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Eqz)
			.byte(WASM.if)
			.byte(EMPTY);
		abort(body, module);
		body.byte(WASM.end);
		body.byte(WASM.i64Const).s64(0n).byte(WASM.localGet)
			.u32(0)
			.byte(WASM.i64Sub)
			.byte(WASM.return);
		body.byte(WASM.end);
		body.byte(WASM.localGet).u32(0).byte(WASM.localGet)
			.u32(1)
			.byte(WASM.i64DivS)
			.byte(WASM.localSet)
			.u32(quotient);
		// a negative quotient that isn't whole rounds down
		body.byte(WASM.localGet).u32(quotient);
		body.byte(WASM.localGet).u32(0).byte(WASM.localGet)
			.u32(1)
			.byte(WASM.i64Xor)
			.byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64LtS);
		body.byte(WASM.localGet).u32(0).byte(WASM.localGet)
			.u32(1)
			.byte(WASM.i64RemS)
			.byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64Ne);
		body.byte(WASM.i32And).byte(0xAD).byte(WASM.i64Sub); // i64.extend_i32_u
		return [{ params: [I64, I64], results: [I64] }, body];
	},
	// luaV_mod: modulo with the sign of the divisor, raising an error for zero
	imod: (module) => {
		const body = new FunctionBody(2);
		const remainder = body.local(I64);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Const)
			.s64(1n)
			.byte(WASM.i64Add)
			.byte(WASM.i64Const)
			.s64(1n)
			.byte(0x58);
		body.byte(WASM.if).byte(EMPTY);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Eqz)
			.byte(WASM.if)
			.byte(EMPTY);
		abort(body, module);
		body.byte(WASM.end);
		body.byte(WASM.i64Const).s64(0n).byte(WASM.return);
		body.byte(WASM.end);
		body.byte(WASM.localGet).u32(0).byte(WASM.localGet)
			.u32(1)
			.byte(WASM.i64RemS)
			.byte(WASM.localSet)
			.u32(remainder);
		body.byte(WASM.localGet).u32(remainder);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Const)
			.s64(0n);
		body.byte(WASM.localGet).u32(remainder).byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64Ne);
		body.byte(WASM.localGet).u32(remainder).byte(WASM.localGet)
			.u32(1)
			.byte(WASM.i64Xor)
			.byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64LtS);
		body.byte(WASM.i32And).byte(WASM.select).byte(WASM.i64Add);
		return [{ params: [I64, I64], results: [I64] }, body];
	},
	// luaV_tointegerns with F2Ieq: a float with an exact integer value, or an error
	f2i: (module) => {
		const body = new FunctionBody(1);
		body.byte(WASM.localGet).u32(0).byte(WASM.f64Floor)
			.byte(WASM.localGet)
			.u32(0)
			.byte(WASM.f64Eq);
		inIntRange(body, 0);
		body.byte(WASM.i32And).byte(WASM.if).byte(I64);
		body.byte(WASM.localGet).u32(0).byte(WASM.i64TruncF64S);
		body.byte(WASM.else);
		abort(body, module);
		body.byte(WASM.end);
		return [{ params: [F64], results: [I64] }, body];
	},
	// luaV_shiftl: shifts of 64 or more bits give 0, negative shifts go right (logically)
	shl: () => {
		const body = new FunctionBody(2);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64LtS)
			.byte(WASM.if)
			.byte(I64);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Const)
			.s64(-64n)
			.byte(WASM.i64LeS)
			.byte(WASM.if)
			.byte(I64);
		body.byte(WASM.i64Const).s64(0n);
		body.byte(WASM.else);
		body.byte(WASM.localGet).u32(0).byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.localGet)
			.u32(1)
			.byte(WASM.i64Sub)
			.byte(WASM.i64ShrU);
		body.byte(WASM.end);
		body.byte(WASM.else);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64Const)
			.s64(64n)
			.byte(WASM.i64GeS)
			.byte(WASM.if)
			.byte(I64);
		body.byte(WASM.i64Const).s64(0n);
		body.byte(WASM.else);
		body.byte(WASM.localGet).u32(0).byte(WASM.localGet)
			.u32(1)
			.byte(WASM.i64Shl);
		body.byte(WASM.end);
		body.byte(WASM.end);
		return [{ params: [I64, I64], results: [I64] }, body];
	},
	// an integer equals a float when the float converts to it exactly (luaV_equalobj)
	eqif: () => {
		const body = new FunctionBody(2);
		body.byte(WASM.localGet).u32(1).byte(WASM.f64Floor)
			.byte(WASM.localGet)
			.u32(1)
			.byte(WASM.f64Eq);
		inIntRange(body, 1);
		body.byte(WASM.i32And).byte(WASM.if).byte(I32);
		body.byte(WASM.localGet).u32(1).byte(WASM.i64TruncF64S)
			.byte(WASM.localGet)
			.u32(0)
			.byte(WASM.i64Eq);
		body.byte(WASM.else).byte(WASM.i32Const).s32(0)
			.byte(WASM.end);
		return [{ params: [I64, F64], results: [I32] }, body];
	},
	ltif: mixedCompare(true, true),
	leif: mixedCompare(true, false),
	ltfi: mixedCompare(false, true),
	lefi: mixedCompare(false, false),
	// forlimit for a float limit: the integer limit for an integer loop, and whether the loop must not run
	forlimit: () => {
		const body = new FunctionBody(3);
		const [lim, init, step] = [0, 1, 2];
		const floored = body.local(F64);
		const limit = body.local(I64);
		// floor, or ceiling for a descending loop
		body.byte(WASM.localGet).u32(lim).byte(WASM.f64Floor)
			.byte(WASM.localSet)
			.u32(floored);
		body.byte(WASM.localGet).u32(step).byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64LtS);
		body.byte(WASM.localGet).u32(lim).byte(WASM.localGet)
			.u32(floored)
			.byte(WASM.f64Ne)
			.byte(WASM.i32And);
		body.byte(WASM.if).byte(EMPTY);
		body.byte(WASM.localGet).u32(floored).byte(WASM.f64Const)
			.f64(1)
			.byte(WASM.f64Add)
			.byte(WASM.localSet)
			.u32(floored);
		body.byte(WASM.end);
		inIntRange(body, floored);
		body.byte(WASM.if).byte(EMPTY);
		body.byte(WASM.localGet).u32(floored).byte(WASM.i64TruncF64S)
			.byte(WASM.localSet)
			.u32(limit);
		body.byte(WASM.else);
		// beyond the integers: a positive limit clips to the largest one, which a descending loop can't reach
		body.byte(WASM.f64Const).f64(0).byte(WASM.localGet)
			.u32(lim)
			.byte(WASM.f64Lt)
			.byte(WASM.if)
			.byte(EMPTY);
		body.byte(WASM.localGet).u32(step).byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64LtS)
			.byte(WASM.if)
			.byte(EMPTY);
		body.byte(WASM.i64Const).s64(0n).byte(WASM.i32Const)
			.s32(1)
			.byte(WASM.return);
		body.byte(WASM.end);
		body.byte(WASM.i64Const).s64(MAX_INT).byte(WASM.localSet)
			.u32(limit);
		body.byte(WASM.else);
		body.byte(WASM.localGet).u32(step).byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64GtS)
			.byte(WASM.if)
			.byte(EMPTY);
		body.byte(WASM.i64Const).s64(0n).byte(WASM.i32Const)
			.s32(1)
			.byte(WASM.return);
		body.byte(WASM.end);
		body.byte(WASM.i64Const).s64(MIN_INT).byte(WASM.localSet)
			.u32(limit);
		body.byte(WASM.end);
		body.byte(WASM.end);
		body.byte(WASM.localGet).u32(limit);
		body.byte(WASM.localGet).u32(step).byte(WASM.i64Const)
			.s64(0n)
			.byte(WASM.i64GtS);
		body.byte(WASM.if).byte(I32);
		body.byte(WASM.localGet).u32(init).byte(WASM.localGet)
			.u32(limit)
			.byte(WASM.i64GtS);
		body.byte(WASM.else);
		body.byte(WASM.localGet).u32(init).byte(WASM.localGet)
			.u32(limit)
			.byte(WASM.i64LtS);
		body.byte(WASM.end);
		return [{ params: [F64, I64, I64], results: [I64, I32] }, body];
	},
};

function constantOperand(constant: Constant): Operand {
	const none = () => {
		throw new Error('no such representation');
	};
	switch (constant.type) {
		case 'integer': {
			return { type: 'i', push: none, tag: none, int: none, float: none, constant: constant.value };
		}
		case 'float': {
			return { type: 'f', push: none, tag: none, int: none, float: none, constant: constant.value };
		}
		case 'boolean': {
			return { type: 'b', push: none, tag: none, int: none, float: none, constant: constant.value ? 1 : 0 };
		}
		case 'nil': {
			return { type: 'z', push: none, tag: none, int: none, float: none };
		}
		default: {
			// strings never equal the values kernels hold
			return { type: 'top', push: none, tag: none, int: none, float: none };
		}
	}
}

/** The functions shared by all kernels: helpers for the less common operations, and what links them together. */
export class Module {
	readonly #typeIndex = new Map<string, number>();
	readonly #helpers = new Map<string, number>();
	readonly types: FuncType[] = [];
	readonly functions: { type: number; body: FunctionBody; }[] = [];
	// thrown to give the call back to the interpreter, and when out of depth
	readonly interpretTag = 0;
	readonly depthTag = 1;
	// set while analyzing, when no code is kept
	dry = false;

	constructor() {
		this.type({ params: [], results: [] });
		this.type({ params: [F64, F64], results: [F64] });
	}

	type(type: FuncType): number {
		const key = typeKey(type);
		let index = this.#typeIndex.get(key);
		if (index === undefined) {
			index = this.types.length;
			this.types.push(type);
			this.#typeIndex.set(key, index);
		}
		return index;
	}

	/** Adds a function, returning its index in the module. */
	add(type: FuncType, body: FunctionBody): number {
		this.functions.push({ type: this.type(type), body });
		return IMPORTED_FUNCTIONS.length + this.functions.length - 1;
	}

	reserve(): number {
		this.functions.push({ type: 0, body: new FunctionBody(0) });
		return IMPORTED_FUNCTIONS.length + this.functions.length - 1;
	}

	define(index: number, type: FuncType, body: FunctionBody): void {
		this.functions[index - IMPORTED_FUNCTIONS.length] = { type: this.type(type), body };
	}

	imported(name: typeof IMPORTED_FUNCTIONS[number]): number {
		return IMPORTED_FUNCTIONS.indexOf(name);
	}

	helper(name: string): number {
		if (this.dry) {
			return 0;
		}
		let index = this.#helpers.get(name);
		if (index === undefined) {
			const [type, body] = HELPERS[name]?.(this) ?? [];
			if (!type || !body) {
				throw new Error(`no helper ${name}`);
			}
			index = this.add(type, body);
			this.#helpers.set(name, index);
		}
		return index;
	}
}

/** Compiles one specialization: analyze() infers its types; emit() generates its code. */
class SpecCompiler {
	readonly #locals = new Map<string, number>();
	// where the code has the stack cost of a call, known once all locals are
	readonly #costAt: number[] = [];
	readonly #budget: number;
	readonly #proto: Proto;
	#shape: Structure | undefined;
	body: FunctionBody;
	state: State = { regs: [], top: undefined };
	callees = new Set<Spec>();
	ret: Ret = 'bot';

	constructor(readonly spec: Spec, readonly module: Module, readonly kernels: Map<ProtoNode, Kernel>, readonly specFor: (kernel: Kernel, params: Kind[]) => Spec) {
		this.#proto = spec.kernel.proto;
		const params = spec.params.flatMap(kind => wasmTypes(kind));
		this.body = new FunctionBody(params.length + 1);
		this.#budget = params.length;
		// parameters arrive in the registers' locals
		let next = 0;
		for (const [register, kind] of spec.params.entries()) {
			if (kind === 'n') {
				this.#locals.set(`${register}n.t`, next);
				this.#locals.set(`${register}n.i`, next + 1);
				this.#locals.set(`${register}n.f`, next + 2);
			} else if (kind !== 'z') {
				this.#locals.set(`${register}${kind}`, next);
			}
			next += wasmTypes(kind).length;
		}
	}

	get #code(): FunctionBody {
		return this.body;
	}

	#local(key: string, type: ValType): number {
		let index = this.#locals.get(key);
		if (index === undefined) {
			index = this.body.local(type);
			this.#locals.set(key, index);
		}
		return index;
	}

	#reg(register: number, kind: 'i' | 'f' | 'b'): number {
		return this.#local(`${register}${kind}`, kind === 'i' ? I64 : (kind === 'f' ? F64 : I32));
	}

	#num(register: number): { t: number; i: number; f: number; } {
		return { t: this.#local(`${register}n.t`, I32), i: this.#local(`${register}n.i`, I64), f: this.#local(`${register}n.f`, F64) };
	}

	// An i32.const of this function's stack cost, filled in by emit
	#cost(): void {
		this.#code.byte(WASM.i32Const);
		this.#costAt.push(this.#code.data.length);
		this.#code.byte(0);
	}

	#get(local: number): void {
		this.#code.get(local);
	}

	#set(local: number): void {
		this.#code.set(local);
	}

	// ---- operands

	#read(register: number): Operand {
		const type = this.state.regs[register];
		if (type === undefined || ['top', 'bot'].includes(type)) {
			throw new Unsupported(`register ${register} has no single type`);
		}
		const none = () => {
			throw new Error('no such representation');
		};
		if (type === 'n') {
			const { t, i, f } = this.#num(register);
			return { type, push: none, tag: () => this.#get(t), int: () => this.#get(i), float: () => this.#get(f) };
		}
		if (isScalar(type)) {
			const local = this.#reg(register, type);
			return { type, push: () => this.#get(local), tag: none, int: none, float: none };
		}
		return { type, push: none, tag: none, int: none, float: none };
	}

	#constant(constant: Constant): Operand {
		const operand = constantOperand(constant);
		if (operand.type === 'i') {
			operand.push = () => this.#code.byte(WASM.i64Const).s64(operand.constant as bigint);
		} else if (operand.type === 'f') {
			operand.push = () => this.#code.byte(WASM.f64Const).f64(operand.constant as number);
		} else if (operand.type === 'b') {
			operand.push = () => this.#code.byte(WASM.i32Const).s32(operand.constant as number);
		}
		return operand;
	}

	#immediate(value: number): Operand {
		return this.#constant({ type: 'integer', value: BigInt(value) });
	}

	#constantAt(index: number): Constant {
		const constant = this.#proto.constants[index];
		if (!constant) {
			throw new Unsupported(`no constant ${index}`);
		}
		return constant;
	}

	#pushFloat(operand: Operand): void {
		if (operand.type === 'i') {
			if (operand.constant !== undefined) {
				this.#code.byte(WASM.f64Const).f64(Number(operand.constant));
				return;
			}
			operand.push();
			this.#code.byte(WASM.f64ConvertI64S);
		} else if (operand.type === 'f') {
			operand.push();
		} else {
			operand.float();
			operand.int();
			this.#code.byte(WASM.f64ConvertI64S);
			operand.tag();
			this.#code.byte(WASM.select);
		}
	}

	// Runs onInt or onFloat with the operand as an integer or a float, by its runtime kind when it's n
	#split(operand: Operand, type: number, onInt: (view: Operand) => void, onFloat: (view: Operand) => void): void {
		if (operand.type === 'i') {
			onInt(operand);
		} else if (operand.type === 'f') {
			onFloat(operand);
		} else {
			operand.tag();
			this.#code.byte(WASM.if).byte(type);
			onFloat({ ...operand, type: 'f', push: operand.float });
			this.#code.byte(WASM.else);
			onInt({ ...operand, type: 'i', push: operand.int });
			this.#code.byte(WASM.end);
		}
	}

	// Pushes an operand converted to an integer, as bitwise operators do, or aborts when it has no exact one
	#pushInteger(operand: Operand): void {
		if (operand.type === 'i') {
			operand.push();
		} else if (operand.type === 'f' && operand.constant !== undefined) {
			const exact = exactInteger(operand.constant as number);
			if (exact === undefined) {
				abort(this.#code, this.module);
			} else {
				this.#code.byte(WASM.i64Const).s64(exact);
			}
		} else {
			this.#split(operand, I64, view => view.push(), (view) => {
				view.push();
				this.#code.byte(WASM.call).u32(this.module.helper('f2i'));
			});
		}
	}

	// ---- writing registers

	#assign(register: number, kind: 'i' | 'f' | 'b'): void {
		this.state.regs[register] = kind;
		this.#set(this.#reg(register, kind));
	}

	// Writes the integer or float on the stack to an n register
	#assignNumber(register: number, isFloat: boolean): void {
		const { t, i, f } = this.#num(register);
		this.#set(isFloat ? f : i);
		this.#code.byte(WASM.i32Const).s32(isFloat ? 1 : 0);
		this.#set(t);
	}

	#copy(to: number, from: Operand): void {
		const type = from.type;
		if (isScalar(type)) {
			from.push();
			this.#assign(to, type);
		} else if (type === 'n') {
			const { t, i, f } = this.#num(to);
			from.tag();
			from.int();
			from.float();
			this.#set(f);
			this.#set(i);
			this.#set(t);
			this.state.regs[to] = 'n';
		} else {
			this.state.regs[to] = type;
		}
	}

	// Widens a register's value to the type a block expects it in
	#convert(register: number, from: Type, to: Type): void {
		if (from === to || to !== 'n' || (from !== 'i' && from !== 'f')) {
			return;
		}
		const { t, i, f } = this.#num(register);
		this.#get(this.#reg(register, from));
		this.#set(from === 'i' ? i : f);
		this.#code.byte(WASM.i32Const).s32(from === 'i' ? 0 : 1);
		this.#set(t);
	}

	// ---- arithmetic

	#intOp(op: ArithOp, left: Operand, right: Operand): boolean {
		const code = this.#code;
		if ((op === 'mod' || op === 'idiv') && right.constant !== undefined) {
			const divisor = right.constant as bigint;
			if (divisor === 0n) {
				abort(code, this.module);
				return false;
			}
			if (divisor > 0n) {
				const remainder = this.body.local(I64);
				left.push();
				code.byte(WASM.i64Const).s64(divisor).byte(WASM.i64RemS)
					.byte(WASM.localSet)
					.u32(remainder);
				if (op === 'mod') {
					// a negative remainder moves up by the divisor
					this.#get(remainder);
					this.#get(remainder);
					code.byte(WASM.i64Const).s64(63n).byte(WASM.i64ShrS)
						.byte(WASM.i64Const)
						.s64(divisor)
						.byte(WASM.i64And)
						.byte(WASM.i64Add);
				} else {
					left.push();
					code.byte(WASM.i64Const).s64(divisor).byte(WASM.i64DivS);
					this.#get(remainder);
					code.byte(WASM.i64Const).s64(63n).byte(WASM.i64ShrS)
						.byte(WASM.i64Add);
				}
				return true;
			}
		}
		left.push();
		right.push();
		switch (op) {
			case 'add': {
				code.byte(WASM.i64Add);
				break;
			}
			case 'sub': {
				code.byte(WASM.i64Sub);
				break;
			}
			case 'mul': {
				code.byte(WASM.i64Mul);
				break;
			}
			case 'mod': {
				code.byte(WASM.call).u32(this.module.helper('imod'));
				break;
			}
			case 'idiv': {
				code.byte(WASM.call).u32(this.module.helper('idiv'));
				break;
			}
			default: {
				throw new Error(`no integer ${op}`);
			}
		}
		return true;
	}

	#floatOp(op: ArithOp, left: Operand, right: Operand): void {
		const code = this.#code;
		if (op === 'pow' && right.type === 'f' && right.constant === 2) {
			const x = this.body.local(F64);
			this.#pushFloat(left);
			code.byte(WASM.localTee).u32(x).byte(WASM.localGet)
				.u32(x)
				.byte(WASM.f64Mul);
			return;
		}
		this.#pushFloat(left);
		this.#pushFloat(right);
		switch (op) {
			case 'add': {
				code.byte(WASM.f64Add);
				break;
			}
			case 'sub': {
				code.byte(WASM.f64Sub);
				break;
			}
			case 'mul': {
				code.byte(WASM.f64Mul);
				break;
			}
			case 'div': {
				code.byte(WASM.f64Div);
				break;
			}
			case 'idiv': {
				code.byte(WASM.f64Div).byte(WASM.f64Floor);
				break;
			}
			case 'mod': {
				code.byte(WASM.call).u32(this.module.dry ? 0 : this.module.imported('fmod'));
				break;
			}
			case 'pow': {
				code.byte(WASM.call).u32(this.module.dry ? 0 : this.module.imported('pow'));
				break;
			}
			default: {
				throw new Error(`no float ${op}`);
			}
		}
	}

	// Returns false when the operation always fails, which ends the path
	#arith(op: ArithOp, left: Operand, right: Operand, dest: number): boolean {
		if (!isNumber(left.type) || !isNumber(right.type)) {
			// a metamethod or an error, which the interpreter handles
			abort(this.#code, this.module);
			return false;
		}
		const code = this.#code;
		if (['band', 'bor', 'bxor', 'shl', 'shr'].includes(op)) {
			this.#pushInteger(left);
			if (op === 'shl' || op === 'shr') {
				if (op === 'shr') {
					code.byte(WASM.i64Const).s64(0n);
				}
				this.#pushInteger(right);
				if (op === 'shr') {
					code.byte(WASM.i64Sub);
				}
				code.byte(WASM.call).u32(this.module.helper('shl'));
			} else {
				this.#pushInteger(right);
				code.byte(op === 'band' ? WASM.i64And : (op === 'bor' ? WASM.i64Or : WASM.i64Xor));
			}
			this.#assign(dest, 'i');
			return true;
		}
		if (op === 'div' || op === 'pow') {
			this.#floatOp(op, left, right);
			this.#assign(dest, 'f');
			return true;
		}
		if (left.type === 'i' && right.type === 'i') {
			if (!this.#intOp(op, left, right)) {
				return false;
			}
			this.#assign(dest, 'i');
			return true;
		}
		if (left.type === 'f' || right.type === 'f') {
			this.#floatOp(op, left, right);
			this.#assign(dest, 'f');
			return true;
		}
		// an n operand: integer arithmetic when both are integers at runtime
		this.#split(left, EMPTY, (ai) => {
			this.#split(right, EMPTY, (bi) => {
				if (this.#intOp(op, ai, bi)) {
					this.#assignNumber(dest, false);
				}
			}, (bf) => {
				this.#floatOp(op, ai, bf);
				this.#assignNumber(dest, true);
			});
		}, (af) => {
			this.#floatOp(op, af, right);
			this.#assignNumber(dest, true);
		});
		this.state.regs[dest] = 'n';
		return true;
	}

	// ---- comparisons, leaving an i32

	#compare(kind: 'eq' | 'lt' | 'le', left: Operand, right: Operand): void {
		const code = this.#code;
		const ints = kind === 'eq' ? WASM.i64Eq : (kind === 'lt' ? WASM.i64LtS : WASM.i64LeS);
		const floats = kind === 'eq' ? WASM.f64Eq : (kind === 'lt' ? WASM.f64Lt : WASM.f64Le);
		const mixed = (i: Operand, float: Operand, intFirst: boolean) => {
			// a small constant integer converts to a float exactly, so they compare as floats (l_intfitsf)
			if (i.constant !== undefined && Math.abs(Number(i.constant)) <= TWO_53) {
				if (intFirst) {
					this.#pushFloat(i);
					float.push();
				} else {
					float.push();
					this.#pushFloat(i);
				}
				code.byte(floats);
				return;
			}
			i.push();
			float.push();
			const name = kind === 'eq' ? 'eqif' : `${kind}${intFirst ? 'if' : 'fi'}`;
			if (!intFirst && kind !== 'eq') {
				// the helpers for a float first take it first
				const fi = this.body.local(F64);
				const ii = this.body.local(I64);
				code.byte(WASM.localSet).u32(fi).byte(WASM.localSet)
					.u32(ii)
					.byte(WASM.localGet)
					.u32(fi)
					.byte(WASM.localGet)
					.u32(ii);
			}
			code.byte(WASM.call).u32(this.module.helper(name));
		};
		this.#split(left, I32, (ai) => {
			this.#split(right, I32, (bi) => {
				ai.push();
				bi.push();
				code.byte(ints);
			}, bf => mixed(ai, bf, true));
		}, (af) => {
			this.#split(right, I32, bi => mixed(bi, af, false), (bf) => {
				af.push();
				bf.push();
				code.byte(floats);
			});
		});
	}

	/** A test's condition: known, computed at runtime by emit(), or always failing. */
	#condition(i: Instruction): 'abort' | { value: boolean; } | { emit: () => void; } {
		switch (i.op) {
			case OP.EQ:
			case OP.EQK:
			case OP.EQI: {
				const left = this.#read(i.a);
				let right: Operand;
				if (i.op === OP.EQ) {
					right = this.#read(i.b);
				} else if (i.op === OP.EQK) {
					right = this.#constant(this.#constantAt(i.b));
				} else {
					right = this.#immediate(i.sb);
				}
				return this.#equality(left, right);
			}
			case OP.LT:
			case OP.LE: {
				const left = this.#read(i.a);
				const right = this.#read(i.b);
				if (!isNumber(left.type) || !isNumber(right.type)) {
					return 'abort';
				}
				return { emit: () => this.#compare(i.op === OP.LT ? 'lt' : 'le', left, right) };
			}
			case OP.LTI:
			case OP.LEI:
			case OP.GTI:
			case OP.GEI: {
				const left = this.#read(i.a);
				if (!isNumber(left.type)) {
					return 'abort';
				}
				const right = this.#immediate(i.sb);
				if (i.op === OP.LTI || i.op === OP.LEI) {
					return { emit: () => this.#compare(i.op === OP.LTI ? 'lt' : 'le', left, right) };
				}
				// a > b is b < a
				return { emit: () => this.#compare(i.op === OP.GTI ? 'lt' : 'le', right, left) };
			}
			case OP.TEST: {
				return this.#truth(this.#read(i.a));
			}
			case OP.TESTSET: {
				return this.#truth(this.#read(i.b));
			}
			default: {
				throw new Unsupported(`no test ${i.op}`);
			}
		}
	}

	#truth(operand: Operand): { value: boolean; } | { emit: () => void; } {
		if (operand.type === 'z') {
			return { value: false };
		}
		if (operand.type === 'b') {
			if (operand.constant !== undefined) {
				return { value: operand.constant === 1 };
			}
			return { emit: () => operand.push() };
		}
		return { value: true };
	}

	#equality(left: Operand, right: Operand): { value: boolean; } | { emit: () => void; } {
		if (left.type === 'top' || right.type === 'top') {
			// a string constant, which no kernel value equals
			return { value: false };
		}
		if (isNumber(left.type) && isNumber(right.type)) {
			return { emit: () => this.#compare('eq', left, right) };
		}
		if (left.type === 'z' || right.type === 'z') {
			return { value: left.type === right.type };
		}
		if (left.type === 'b' && right.type === 'b') {
			return {
				emit: () => {
					left.push();
					right.push();
					this.#code.byte(WASM.i32Eq);
				},
			};
		}
		if (left.type.startsWith('fn') && right.type.startsWith('fn')) {
			// different closures of the same function differ
			throw new Unsupported('compares functions');
		}
		return { value: false };
	}

	// ---- calls

	#call(i: Instruction, tail: boolean): 'dead' | 'ok' | 'return' {
		const callee = this.state.regs[i.a];
		if (!callee?.startsWith('fn')) {
			throw new Unsupported('calls something other than a kernel');
		}
		const kernel = this.kernels.values().find(other => other.id === Number(callee.slice(2)));
		if (!kernel) {
			throw new Unsupported('calls an unknown kernel');
		}
		let nargs = i.b - 1;
		if (i.b === 0) {
			if (this.state.top === undefined) {
				throw new Unsupported('arguments up to an unknown top');
			}
			nargs = this.state.top - i.a - 1;
		}
		const args: Operand[] = [];
		const kinds: Kind[] = [];
		for (let nth = 0; nth < kernel.proto.numparams; nth++) {
			if (nth < nargs) {
				const arg = this.#read(i.a + 1 + nth);
				if (arg.type.startsWith('fn')) {
					throw new Unsupported('passes a function');
				}
				args.push(arg);
				kinds.push(arg.type as Kind);
			} else {
				kinds.push('z');
			}
		}
		const spec = this.specFor(kernel, kinds);
		if (spec.failed) {
			throw new Unsupported(`calls ${spec.failed}`);
		}
		this.callees.add(spec);
		const code = this.#code;
		const push = () => {
			for (const arg of args) {
				if (arg.type === 'n') {
					arg.tag();
					arg.int();
					arg.float();
				} else if (arg.type !== 'z') {
					arg.push();
				}
			}
		};
		const ret = spec.ret;
		if (ret === 'top') {
			throw new Unsupported('calls a kernel without a single result type');
		}
		this.state.top = undefined;
		if (tail) {
			if (ret === this.spec.ret || (ret === 'bot' && wasmTypes(this.spec.ret).length === 0)) {
				// no stack to grow, so no depth to count
				push();
				// the callee replaces this frame, so the budget stays
				this.#get(this.#budget);
				code.byte(WASM.returnCall).u32(spec.index ?? 0);
				this.#returned(ret === 'bot' ? 'bot' : ret);
				return 'return';
			}
			push();
			this.#get(this.#budget);
			this.#cost();
			code.byte(WASM.i32Sub).byte(WASM.call).u32(spec.index ?? 0);
			if (ret === 'bot') {
				code.byte(WASM.unreachable);
				return 'dead';
			}
			this.#returnStack(ret);
			return 'return';
		}
		push();
		this.#get(this.#budget);
		this.#cost();
		code.byte(WASM.i32Sub).byte(WASM.call).u32(spec.index ?? 0);
		if (ret === 'bot') {
			// it never returns
			code.byte(WASM.unreachable);
			return 'dead';
		}
		const nresults = i.c - 1;
		if (nresults === 0) {
			for (let nth = 0; nth < wasmTypes(ret).length; nth++) {
				code.byte(WASM.drop);
			}
			return 'ok';
		}
		if (ret === 'void') {
			if (nresults === -1) {
				this.state.top = i.a;
				return 'ok';
			}
			this.state.regs[i.a] = 'z';
		} else if (ret === 'n') {
			const { t, i: int, f } = this.#num(i.a);
			this.#set(f);
			this.#set(int);
			this.#set(t);
			this.state.regs[i.a] = 'n';
		} else if (ret === 'z') {
			this.state.regs[i.a] = 'z';
		} else {
			this.#assign(i.a, ret);
		}
		if (nresults === -1) {
			this.state.top = i.a + 1;
		}
		for (let nth = 1; nth < nresults; nth++) {
			this.state.regs[i.a + nth] = 'z';
		}
		return 'ok';
	}

	// ---- returns

	#returned(ret: Ret): void {
		this.ret = joinRet(this.ret, ret);
	}

	// Returns the callee results on the stack, converting them to this function's result type
	#returnStack(ret: Ret): void {
		this.#returned(ret);
		const target = this.spec.ret;
		if (ret === target || this.module.dry) {
			this.#code.byte(WASM.return);
			return;
		}
		if (target === 'n' && (ret === 'i' || ret === 'f')) {
			const local = this.body.local(ret === 'i' ? I64 : F64);
			this.#set(local);
			const tag = ret === 'i' ? 0 : 1;
			this.#code.byte(WASM.i32Const).s32(tag);
			if (ret === 'i') {
				this.#get(local);
				this.#code.byte(WASM.f64Const).f64(0);
			} else {
				this.#code.byte(WASM.i64Const).s64(0n);
				this.#get(local);
			}
			this.#code.byte(WASM.return);
			return;
		}
		throw new Unsupported(`returns ${ret} as ${target}`);
	}

	#return(values: Operand[]): void {
		if (values.length === 0) {
			this.#returned('void');
			this.#code.byte(WASM.return);
			return;
		}
		const [value] = values;
		if (values.length > 1 || !value) {
			throw new Unsupported('returns several values');
		}
		const type = value.type;
		if (!isKind(type)) {
			throw new Unsupported(`returns ${type}`);
		}
		this.#returned(type);
		const target = this.module.dry ? type : this.spec.ret;
		if (target === 'n') {
			if (type === 'n') {
				value.tag();
				value.int();
				value.float();
			} else if (type === 'i') {
				this.#code.byte(WASM.i32Const).s32(0);
				value.push();
				this.#code.byte(WASM.f64Const).f64(0);
			} else if (type === 'f') {
				this.#code.byte(WASM.i32Const).s32(1).byte(WASM.i64Const)
					.s64(0n);
				value.push();
			} else {
				throw new Unsupported(`returns ${type} as n`);
			}
		} else if (target === type) {
			if (type !== 'z') {
				value.push();
			}
		} else {
			throw new Unsupported(`returns ${type} as ${target}`);
		}
		this.#code.byte(WASM.return);
	}

	// ---- instructions

	/** Emits a body instruction; false when the path ends (it always aborts or never returns). */
	#instruction(pc: number): boolean {
		const code = this.#proto.code;
		const i = decode(code[pc] ?? 0);
		const regs = this.state.regs;
		if (i.op !== OP.CALL) {
			this.state.top = undefined;
		}
		const arith = ARITH[i.op];
		if (arith !== undefined) {
			const left = this.#read(i.b);
			let right: Operand;
			if (i.op === OP.ADDI) {
				right = this.#immediate(i.sc);
			} else if (i.op >= OP.ADDK && i.op <= OP.BXORK) {
				right = this.#constant(this.#constantAt(i.c));
			} else {
				right = this.#read(i.c);
			}
			return this.#arith(arith, left, right, i.a);
		}
		switch (i.op) {
			case OP.MOVE: {
				this.#copy(i.a, this.#read(i.b));
				return true;
			}
			case OP.LOADI: {
				this.#copy(i.a, this.#immediate(i.sbx));
				return true;
			}
			case OP.LOADF: {
				this.#copy(i.a, this.#constant({ type: 'float', value: i.sbx }));
				return true;
			}
			case OP.LOADK: {
				this.#copy(i.a, this.#constant(this.#constantAt(i.bx)));
				return true;
			}
			case OP.LOADKX: {
				this.#copy(i.a, this.#constant(this.#constantAt((code[pc + 1] ?? 0) >>> 7)));
				return true;
			}
			case OP.LOADFALSE:
			case OP.LFALSESKIP: {
				this.#copy(i.a, this.#constant({ type: 'boolean', value: false }));
				return true;
			}
			case OP.LOADTRUE: {
				this.#copy(i.a, this.#constant({ type: 'boolean', value: true }));
				return true;
			}
			case OP.CLOSE: {
				return true;
			}
			case OP.LOADNIL: {
				for (let nth = 0; nth <= i.b; nth++) {
					regs[i.a + nth] = 'z';
				}
				return true;
			}
			case OP.GETUPVAL: {
				const value = this.spec.kernel.upvalues.get(i.b);
				if (!value) {
					throw new Unsupported(`upvalue ${i.b}`);
				}
				if (value.kind === 'number') {
					this.#copy(i.a, this.#constant(value.constant));
				} else {
					const kernel = this.kernels.get(value.node);
					if (!kernel) {
						throw new Unsupported('an upvalue that is no kernel');
					}
					regs[i.a] = `fn${kernel.id}`;
				}
				return true;
			}
			case OP.SHRI:
			case OP.SHLI: {
				// SHRI is R[B] >> sC; SHLI is sC << R[B]
				const register = this.#read(i.b);
				const immediate = this.#immediate(i.sc);
				if (i.op === OP.SHRI) {
					return this.#arith('shr', register, immediate, i.a);
				}
				return this.#arith('shl', immediate, register, i.a);
			}
			case OP.UNM: {
				const left = this.#read(i.b);
				if (left.type === 'i') {
					this.#code.byte(WASM.i64Const).s64(0n);
					left.push();
					this.#code.byte(WASM.i64Sub);
					this.#assign(i.a, 'i');
				} else if (left.type === 'f') {
					left.push();
					this.#code.byte(WASM.f64Neg);
					this.#assign(i.a, 'f');
				} else if (left.type === 'n') {
					this.#split(left, EMPTY, (view) => {
						this.#code.byte(WASM.i64Const).s64(0n);
						view.push();
						this.#code.byte(WASM.i64Sub);
						this.#assignNumber(i.a, false);
					}, (view) => {
						view.push();
						this.#code.byte(WASM.f64Neg);
						this.#assignNumber(i.a, true);
					});
					regs[i.a] = 'n';
				} else {
					abort(this.#code, this.module);
					return false;
				}
				return true;
			}
			case OP.BNOT: {
				const left = this.#read(i.b);
				if (!isNumber(left.type)) {
					abort(this.#code, this.module);
					return false;
				}
				this.#pushInteger(left);
				this.#code.byte(WASM.i64Const).s64(-1n).byte(WASM.i64Xor);
				this.#assign(i.a, 'i');
				return true;
			}
			case OP.NOT: {
				const truth = this.#truth(this.#read(i.b));
				if ('value' in truth) {
					this.#code.byte(WASM.i32Const).s32(truth.value ? 0 : 1);
				} else {
					truth.emit();
					this.#code.byte(WASM.i32Eqz);
				}
				this.#assign(i.a, 'b');
				return true;
			}
			case OP.CALL: {
				return this.#call(i, false) === 'ok';
			}
			default: {
				throw new Unsupported(`instruction ${i.op}`);
			}
		}
	}

	// ---- block exits

	#exit(block: Block): Exit {
		const term = block.term;
		const code = this.#proto.code;
		switch (term.kind) {
			case 'goto': {
				return { kind: 'jump', edge: { to: term.to, state: cloneState(this.state) } };
			}
			case 'return': {
				const i = decode(code[term.pc] ?? 0);
				if (i.op === OP.TAILCALL) {
					return ({ kind: this.#call(i, true) === 'dead' ? 'dead' : 'return' });
				}
				let count = 0;
				if (i.op === OP.RETURN1) {
					count = 1;
				} else if (i.op === OP.RETURN) {
					count = i.b - 1;
					if (i.b === 0) {
						if (this.state.top === undefined) {
							throw new Unsupported('returns up to an unknown top');
						}
						count = this.state.top - i.a;
					}
				}
				const values: Operand[] = [];
				for (let nth = 0; nth < count; nth++) {
					values.push(this.#read(i.a + nth));
				}
				this.#return(values);
				return { kind: 'return' };
			}
			case 'test': {
				const i = decode(code[term.pc] ?? 0);
				const condition = this.#condition(i);
				this.state.top = undefined;
				if (condition === 'abort') {
					abort(this.#code, this.module);
					return { kind: 'dead' };
				}
				// TESTSET copies its value along the taken branch
				const takenState = cloneState(this.state);
				let action: (() => void) | undefined;
				if (i.op === OP.TESTSET) {
					const value = this.#read(i.b);
					takenState.regs[i.a] = value.type;
					action = () => {
						const saved = this.state;
						this.state = cloneState(saved);
						this.#copy(i.a, value);
						this.state = saved;
					};
				}
				const taken: Edge = { to: term.taken, state: takenState, action };
				const fall: Edge = { to: term.fall, state: cloneState(this.state) };
				if ('value' in condition) {
					return { kind: 'jump', edge: condition.value === i.k ? taken : fall };
				}
				return {
					kind: 'branch',
					cond: () => {
						condition.emit();
						if (!i.k) {
							this.#code.byte(WASM.i32Eqz);
						}
					},
					taken,
					fall,
				};
			}
			case 'forprep': {
				return this.#forprep(decode(code[term.pc] ?? 0).a, term.enter, term.skip);
			}
			case 'forloop': {
				return this.#forloop(decode(code[term.pc] ?? 0).a, term.again, term.exit);
			}
		}
	}

	// Prepares an integer loop from integer views of init and step: counter, step and control in R[A..A+2]
	#intForPrep(base: number, init: Operand, limit: Operand, step: Operand, skip: number, write: (register: number, local: number) => void): void {
		const code = this.#code;
		const initL = this.body.local(I64);
		const stepL = this.body.local(I64);
		const limitL = this.body.local(I64);
		init.push();
		this.#set(initL);
		step.push();
		this.#set(stepL);
		this.#get(stepL);
		code.byte(WASM.i64Eqz).byte(WASM.if).byte(EMPTY);
		abort(code, this.module);
		code.byte(WASM.end);
		// the limit, as forlimit converts it
		this.#split(limit, EMPTY, (li) => {
			li.push();
			this.#set(limitL);
			this.#get(stepL);
			code.byte(WASM.i64Const).s64(0n).byte(WASM.i64GtS)
				.byte(WASM.if)
				.byte(I32);
			this.#get(initL);
			this.#get(limitL);
			code.byte(WASM.i64GtS).byte(WASM.else);
			this.#get(initL);
			this.#get(limitL);
			code.byte(WASM.i64LtS).byte(WASM.end);
			this.#set(skip);
		}, (lf) => {
			lf.push();
			this.#get(initL);
			this.#get(stepL);
			code.byte(WASM.call).u32(this.module.helper('forlimit'));
			this.#set(skip);
			this.#set(limitL);
		});
		// the iteration count, computed without overflow
		const count = this.body.local(I64);
		this.#get(stepL);
		code.byte(WASM.i64Const).s64(0n).byte(WASM.i64GtS)
			.byte(WASM.if)
			.byte(I64);
		this.#get(limitL);
		this.#get(initL);
		code.byte(WASM.i64Sub);
		this.#get(stepL);
		code.byte(WASM.i64DivU).byte(WASM.else);
		this.#get(initL);
		this.#get(limitL);
		code.byte(WASM.i64Sub);
		code.byte(WASM.i64Const).s64(0n);
		this.#get(stepL);
		code.byte(WASM.i64Const).s64(1n).byte(WASM.i64Add)
			.byte(WASM.i64Sub)
			.byte(WASM.i64Const)
			.s64(1n)
			.byte(WASM.i64Add);
		code.byte(WASM.i64DivU).byte(WASM.end);
		this.#set(count);
		write(base, count);
		write(base + 1, stepL);
		write(base + 2, initL);
	}

	#floatForPrep(base: number, init: Operand, limit: Operand, step: Operand, skip: number, write: (register: number, local: number) => void): void {
		const code = this.#code;
		const initL = this.body.local(F64);
		const stepL = this.body.local(F64);
		const limitL = this.body.local(F64);
		this.#pushFloat(limit);
		this.#set(limitL);
		this.#pushFloat(step);
		this.#set(stepL);
		this.#pushFloat(init);
		this.#set(initL);
		this.#get(stepL);
		code.byte(WASM.f64Const).f64(0).byte(WASM.f64Eq)
			.byte(WASM.if)
			.byte(EMPTY);
		abort(code, this.module);
		code.byte(WASM.end);
		code.byte(WASM.f64Const).f64(0);
		this.#get(stepL);
		code.byte(WASM.f64Lt).byte(WASM.if).byte(I32);
		this.#get(limitL);
		this.#get(initL);
		code.byte(WASM.f64Lt).byte(WASM.else);
		this.#get(initL);
		this.#get(limitL);
		code.byte(WASM.f64Lt).byte(WASM.end);
		this.#set(skip);
		write(base, limitL);
		write(base + 1, stepL);
		write(base + 2, initL);
	}

	#forprep(base: number, enter: number, skipTo: number): Exit {
		const init = this.#read(base);
		const limit = this.#read(base + 1);
		const step = this.#read(base + 2);
		if (!isNumber(init.type) || !isNumber(limit.type) || !isNumber(step.type)) {
			abort(this.#code, this.module);
			return { kind: 'dead' };
		}
		const skip = this.body.local(I32);
		if (init.type === 'i' && step.type === 'i') {
			this.#intForPrep(base, init, limit, step, skip, (register, local) => {
				this.#get(local);
				this.#assign(register, 'i');
			});
		} else if (init.type === 'f' || step.type === 'f') {
			this.#floatForPrep(base, init, limit, step, skip, (register, local) => {
				this.#get(local);
				this.#assign(register, 'f');
			});
		} else {
			// integer loop when both are integers at runtime, float loop otherwise
			const write = (isFloat: boolean) => (register: number, local: number) => {
				this.#get(local);
				this.#assignNumber(register, isFloat);
			};
			const asInt = (operand: Operand): Operand => (operand.type === 'n' ? { ...operand, type: 'i', push: operand.int } : operand);
			const isInt = (operand: Operand) => {
				if (operand.type === 'n') {
					operand.tag();
					this.#code.byte(WASM.i32Eqz);
				} else {
					this.#code.byte(WASM.i32Const).s32(1);
				}
			};
			isInt(init);
			isInt(step);
			this.#code.byte(WASM.i32And).byte(WASM.if).byte(EMPTY);
			this.#intForPrep(base, asInt(init), limit, asInt(step), skip, write(false));
			this.#code.byte(WASM.else);
			this.#floatForPrep(base, init, limit, step, skip, write(true));
			this.#code.byte(WASM.end);
			for (let nth = 0; nth < 3; nth++) {
				this.state.regs[base + nth] = 'n';
			}
		}
		const state = cloneState(this.state);
		return {
			kind: 'branch',
			cond: () => {
				this.#get(skip);
				this.#code.byte(WASM.i32Eqz);
			},
			taken: { to: enter, state },
			fall: { to: skipTo, state: cloneState(state) },
		};
	}

	#forloop(base: number, again: number, exit: number): Exit {
		const stepType = this.state.regs[base + 1];
		const code = this.#code;
		const state = cloneState(this.state);
		if (stepType === 'i') {
			const count = this.#reg(base, 'i');
			const step = this.#reg(base + 1, 'i');
			const control = this.#reg(base + 2, 'i');
			return {
				kind: 'branch',
				cond: () => {
					this.#get(count);
					code.byte(WASM.i64Eqz).byte(WASM.i32Eqz);
				},
				taken: {
					to: again,
					state,
					action: () => {
						this.#get(count);
						code.byte(WASM.i64Const).s64(1n).byte(WASM.i64Sub);
						this.#set(count);
						this.#get(control);
						this.#get(step);
						code.byte(WASM.i64Add);
						this.#set(control);
					},
				},
				fall: { to: exit, state: cloneState(state) },
			};
		}
		if (stepType === 'f' || stepType === 'n') {
			// a float loop: the next value, kept while the test decides whether to take it
			const next = this.body.local(F64);
			const floatTest = (limit: number, step: number, control: number) => {
				this.#get(control);
				this.#get(step);
				code.byte(WASM.f64Add);
				this.#set(next);
				code.byte(WASM.f64Const).f64(0);
				this.#get(step);
				code.byte(WASM.f64Lt).byte(WASM.if).byte(I32);
				this.#get(next);
				this.#get(limit);
				code.byte(WASM.f64Le).byte(WASM.else);
				this.#get(limit);
				this.#get(next);
				code.byte(WASM.f64Le).byte(WASM.end);
			};
			if (stepType === 'f') {
				const [limit, step, control] = [this.#reg(base, 'f'), this.#reg(base + 1, 'f'), this.#reg(base + 2, 'f')];
				return {
					kind: 'branch',
					cond: () => floatTest(limit, step, control),
					taken: {
						to: again,
						state,
						action: () => {
							this.#get(next);
							this.#set(control);
						},
					},
					fall: { to: exit, state: cloneState(state) },
				};
			}
			const [count, step, control] = [this.#num(base), this.#num(base + 1), this.#num(base + 2)];
			return {
				kind: 'branch',
				cond: () => {
					this.#get(step.t);
					code.byte(WASM.if).byte(I32);
					floatTest(count.f, step.f, control.f);
					code.byte(WASM.else);
					this.#get(count.i);
					code.byte(WASM.i64Eqz).byte(WASM.i32Eqz);
					code.byte(WASM.end);
				},
				taken: {
					to: again,
					state,
					action: () => {
						this.#get(step.t);
						code.byte(WASM.if).byte(EMPTY);
						this.#get(next);
						this.#set(control.f);
						code.byte(WASM.else);
						this.#get(count.i);
						code.byte(WASM.i64Const).s64(1n).byte(WASM.i64Sub);
						this.#set(count.i);
						this.#get(control.i);
						this.#get(step.i);
						code.byte(WASM.i64Add);
						this.#set(control.i);
						code.byte(WASM.end);
					},
				},
				fall: { to: exit, state: cloneState(state) },
			};
		}
		throw new Unsupported('a loop without a numeric step');
	}

	// ---- analysis

	#entryState(): State {
		const regs: Type[] = Array.from({ length: this.#proto.maxstacksize }, () => 'bot');
		for (const [register, kind] of this.spec.params.entries()) {
			regs[register] = kind;
		}
		return { regs, top: undefined };
	}

	#tree(block: number, context: Context[], analysis: Analysis): void {
		const shape = this.#shape;
		if (!shape) {
			return;
		}
		const merges = (shape.children.get(block) ?? []).filter(child => shape.merges.has(child));
		merges.sort((left, right) => (shape.rpo.get(right) ?? 0) - (shape.rpo.get(left) ?? 0));
		if (shape.loopHeaders.has(block)) {
			this.#code.byte(WASM.loop).byte(EMPTY);
			this.#within(block, merges, [...context, { kind: 'loop', block }], analysis);
			this.#code.byte(WASM.end);
		} else {
			this.#within(block, merges, context, analysis);
		}
	}

	#within(block: number, merges: number[], context: Context[], analysis: Analysis): void {
		const [outer, ...rest] = merges;
		if (outer !== undefined) {
			this.#code.byte(WASM.block).byte(EMPTY);
			this.#within(block, rest, [...context, { kind: 'block', block: outer }], analysis);
			this.#code.byte(WASM.end);
			this.#tree(outer, context, analysis);
			return;
		}
		const entry = analysis.inStates.get(block);
		const blockInfo = this.spec.kernel.blocks[block];
		if (!entry || !blockInfo) {
			throw new Error(`block ${block} wasn't analyzed`);
		}
		this.state = cloneState(entry);
		if (!blockInfo.body.every(pc => this.#instruction(pc))) {
			return;
		}
		const exit = this.#exit(blockInfo);
		if (exit.kind === 'jump') {
			this.#branch(block, exit.edge, context, analysis);
		} else if (exit.kind === 'branch') {
			exit.cond();
			this.#code.byte(WASM.if).byte(EMPTY);
			this.#branch(block, exit.taken, [...context, { kind: 'if' }], analysis);
			this.#code.byte(WASM.else);
			this.#branch(block, exit.fall, [...context, { kind: 'if' }], analysis);
			this.#code.byte(WASM.end);
		}
	}

	#branch(from: number, edge: Edge, context: Context[], analysis: Analysis): void {
		const shape = this.#shape;
		const target = analysis.inStates.get(edge.to);
		if (!shape || !target) {
			throw new Error(`edge to unanalyzed block ${edge.to}`);
		}
		edge.action?.();
		for (const [register, type] of edge.state.regs.entries()) {
			this.#convert(register, type ?? 'bot', target.regs[register] ?? 'bot');
		}
		const backward = (shape.rpo.get(edge.to) ?? 0) <= (shape.rpo.get(from) ?? 0);
		if (backward || shape.merges.has(edge.to)) {
			const kind = backward ? 'loop' : 'block';
			const index = context.findLastIndex(entry => entry.kind === kind && entry.block === edge.to);
			if (index === -1) {
				throw new Error(`no enclosing ${kind} for block ${edge.to}`);
			}
			this.#code.byte(WASM.br).u32(context.length - 1 - index);
		} else {
			this.#tree(edge.to, context, analysis);
		}
	}

	/** Infers each block's entry types, which edges can run, and the result type, with no code kept. */
	analyze(): Analysis {
		const blocks = this.spec.kernel.blocks;
		const inStates = new Map<number, State>([[0, this.#entryState()]]);
		const successors = new Map<number, number[]>();
		const pending = [0];
		while (pending.length > 0) {
			const id = pending.shift() ?? 0;
			const block = blocks[id];
			const entry = inStates.get(id);
			if (!block || !entry) {
				continue;
			}
			this.body = new FunctionBody(this.body.paramCount);
			this.state = cloneState(entry);
			const edges: Edge[] = [];
			if (block.body.every(pc => this.#instruction(pc))) {
				const exit = this.#exit(block);
				if (exit.kind === 'jump') {
					edges.push(exit.edge);
				} else if (exit.kind === 'branch') {
					edges.push(exit.taken, exit.fall);
				}
			}
			successors.set(id, edges.map(edge => edge.to));
			for (const edge of edges) {
				const known = inStates.get(edge.to);
				if (!known) {
					inStates.set(edge.to, cloneState(edge.state));
					pending.push(edge.to);
					continue;
				}
				let changed = false;
				for (const [register, type] of edge.state.regs.entries()) {
					const joined = join(known.regs[register] ?? 'bot', type ?? 'bot');
					if (joined === known.regs[register]) {
						continue;
					}

					known.regs[register] = joined;
					changed = true;
				}
				if (known.top !== edge.state.top && known.top !== undefined) {
					known.top = undefined;
					changed = true;
				}
				if (changed && !pending.includes(edge.to)) {
					pending.push(edge.to);
				}
			}
		}
		return { inStates, successors, ret: this.ret, callees: this.callees };
	}

	// ---- code generation, by Ramsey's "Beyond Relooper" translation of a reducible graph

	emit(analysis: Analysis, shape: Structure): FunctionBody {
		this.#shape = shape;
		const code = this.#code;
		// out of stack budget: give the call back to the interpreter; only calls use the budget
		if (analysis.callees.size > 0) {
			this.#get(this.#budget);
			this.#cost();
			code.byte(WASM.i32LtS).byte(WASM.if).byte(EMPTY)
				.byte(WASM.throw)
				.u32(this.module.depthTag)
				.byte(WASM.end);
		}
		// the first block may be a loop header that expects wider types than the parameters
		const first = analysis.inStates.get(0);
		for (const [register, type] of this.#entryState().regs.entries()) {
			this.#convert(register, type, first?.regs[register] ?? 'bot');
		}
		this.#tree(0, [], analysis);
		code.byte(WASM.unreachable);
		// a call's share of the budget: 64 bytes of V8's stack per 8 locals, which its frames hold, and 8 Lua stack slots
		const locals = this.body.paramCount + this.body.locals.length;
		const cost = Math.min(MAX_COST, Math.max(1 + Math.ceil(locals / 8), Math.ceil((this.#proto.maxstacksize + 1) / 8)));
		for (const at of this.#costAt) {
			code.data[at] = cost;
		}
		return this.body;
	}
}

type Context = { kind: 'if'; block?: undefined; } | { kind: 'loop' | 'block'; block: number; };

function paramCombos(count: number): Kind[][] {
	if (count > MAX_EXACT_PARAMS) {
		return (['i', 'f', 'n'] as const).map(kind => Array.from({ length: count }, (): Kind => kind));
	}
	const combos: Kind[][] = [];
	for (let mask = 0; mask < 2 ** count; mask++) {
		combos.push(Array.from({ length: count }, (_, nth) => ((mask >> nth) & 1 ? 'f' : 'i')));
	}
	return combos;
}

// Stores a specialization's result in the function's stack slot, leaving how many results there are
function storeResult(body: FunctionBody, ret: Ret, func: number): void {
	const storeTag = (tag: number) => {
		body.byte(WASM.localGet).u32(func).byte(WASM.i32Const)
			.s32(tag)
			.byte(WASM.i32Store8)
			.u32(0)
			.u32(8);
	};
	switch (ret) {
		case 'i': {
			const value = body.local(I64);
			body.byte(WASM.localSet).u32(value).byte(WASM.localGet)
				.u32(func)
				.byte(WASM.localGet)
				.u32(value)
				.byte(WASM.i64Store)
				.u32(3)
				.u32(0);
			storeTag(TAG_INT);
			break;
		}
		case 'f': {
			const value = body.local(F64);
			body.byte(WASM.localSet).u32(value).byte(WASM.localGet)
				.u32(func)
				.byte(WASM.localGet)
				.u32(value)
				.byte(WASM.f64Store)
				.u32(3)
				.u32(0);
			storeTag(TAG_FLOAT);
			break;
		}
		case 'n': {
			const [tag, int, float] = [body.local(I32), body.local(I64), body.local(F64)];
			body.byte(WASM.localSet).u32(float).byte(WASM.localSet)
				.u32(int)
				.byte(WASM.localSet)
				.u32(tag);
			body.byte(WASM.localGet).u32(tag).byte(WASM.if)
				.byte(EMPTY);
			body.byte(WASM.localGet).u32(func).byte(WASM.localGet)
				.u32(float)
				.byte(WASM.f64Store)
				.u32(3)
				.u32(0);
			storeTag(TAG_FLOAT);
			body.byte(WASM.else);
			body.byte(WASM.localGet).u32(func).byte(WASM.localGet)
				.u32(int)
				.byte(WASM.i64Store)
				.u32(3)
				.u32(0);
			storeTag(TAG_INT);
			body.byte(WASM.end);
			break;
		}
		case 'b': {
			const value = body.local(I32);
			body.byte(WASM.localSet).u32(value);
			body.byte(WASM.localGet).u32(func);
			body.byte(WASM.i32Const).s32(TAG_TRUE).byte(WASM.i32Const)
				.s32(TAG_FALSE)
				.byte(WASM.localGet)
				.u32(value)
				.byte(WASM.select);
			body.byte(WASM.i32Store8).u32(0).u32(8);
			break;
		}
		case 'z': {
			storeTag(TAG_NIL);
			break;
		}
		case 'void': {
			body.byte(WASM.i32Const).s32(0);
			return;
		}
		default: {
			// it never returns
			body.byte(WASM.unreachable);
			return;
		}
	}
	body.byte(WASM.i32Const).s32(1);
}

// The entry the interpreter calls through the table: (func, nargs, depth) -> results at func, or -1 or -2
function entryFunction(kernel: Kernel, module: Module, specOf: (params: Kind[]) => Spec | undefined): FunctionBody {
	const body = new FunctionBody(3);
	const [func, nargs, depth] = [0, 1, 2];
	const count = kernel.proto.numparams;
	const exact = count <= MAX_EXACT_PARAMS;
	// missing arguments are nil, which no specialization takes
	body.byte(WASM.localGet).u32(nargs).byte(WASM.i32Const)
		.s32(count)
		.byte(WASM.i32LtS)
		.byte(WASM.if)
		.byte(EMPTY);
	body.byte(WASM.i32Const).s32(-1).byte(WASM.return)
		.byte(WASM.end);
	const tags: number[] = [];
	const mask = body.local(I32);
	const ints = body.local(I32);
	const floats = body.local(I32);
	body.byte(WASM.i32Const).s32(0).byte(WASM.localSet)
		.u32(mask);
	body.byte(WASM.i32Const).s32(1).byte(WASM.localSet)
		.u32(ints);
	body.byte(WASM.i32Const).s32(1).byte(WASM.localSet)
		.u32(floats);
	for (let nth = 0; nth < count; nth++) {
		const tag = body.local(I32);
		tags.push(tag);
		body.byte(WASM.localGet).u32(func).byte(WASM.i32Load8U)
			.u32(0)
			.u32((SLOT * (nth + 1)) + 8)
			.byte(WASM.localSet)
			.u32(tag);
		// not a number: the interpreter runs the call
		body.byte(WASM.localGet).u32(tag).byte(WASM.i32Const)
			.s32(TAG_INT)
			.byte(WASM.i32Ne);
		body.byte(WASM.localGet).u32(tag).byte(WASM.i32Const)
			.s32(TAG_FLOAT)
			.byte(WASM.i32Ne)
			.byte(WASM.i32And);
		body.byte(WASM.if).byte(EMPTY).byte(WASM.i32Const)
			.s32(-1)
			.byte(WASM.return)
			.byte(WASM.end);
		const isFloat = () => body.byte(WASM.localGet).u32(tag).byte(WASM.i32Const)
			.s32(TAG_FLOAT)
			.byte(WASM.i32Eq);
		isFloat();
		if (exact) {
			body.byte(WASM.i32Const).s32(nth).byte(WASM.i32Shl);
			body.byte(WASM.localGet).u32(mask).byte(WASM.i32Or)
				.byte(WASM.localSet)
				.u32(mask);
		} else {
			body.byte(WASM.localGet).u32(floats).byte(WASM.i32And)
				.byte(WASM.localSet)
				.u32(floats);
			isFloat();
			body.byte(WASM.i32Eqz).byte(WASM.localGet).u32(ints)
				.byte(WASM.i32And)
				.byte(WASM.localSet)
				.u32(ints);
		}
	}
	const combos = paramCombos(count);
	for (const [index, params] of combos.entries()) {
		if (exact) {
			body.byte(WASM.localGet).u32(mask).byte(WASM.i32Const)
				.s32(index)
				.byte(WASM.i32Eq);
		} else if (index === 0) {
			body.byte(WASM.localGet).u32(ints);
		} else if (index === 1) {
			body.byte(WASM.localGet).u32(floats);
		} else {
			body.byte(WASM.i32Const).s32(1);
		}
		body.byte(WASM.if).byte(EMPTY);
		const spec = specOf(params);
		if (spec?.index === undefined) {
			body.byte(WASM.i32Const).s32(-1).byte(WASM.return);
		} else {
			body.byte(WASM.try).byte(I32);
			for (const [nth, kind] of params.entries()) {
				const offset = SLOT * (nth + 1);
				const tag = tags[nth] ?? 0;
				if (kind === 'n') {
					body.byte(WASM.localGet).u32(tag).byte(WASM.i32Const)
						.s32(TAG_FLOAT)
						.byte(WASM.i32Eq);
				}
				if (kind === 'i' || kind === 'n') {
					body.byte(WASM.localGet).u32(func).byte(WASM.i64Load)
						.u32(3)
						.u32(offset);
				}
				if (kind === 'f' || kind === 'n') {
					body.byte(WASM.localGet).u32(func).byte(WASM.f64Load)
						.u32(3)
						.u32(offset);
				}
			}
			body.byte(WASM.localGet).u32(depth).byte(WASM.call)
				.u32(spec.index);
			storeResult(body, spec.ret, func);
			body.byte(WASM.catch).u32(module.interpretTag).byte(WASM.i32Const)
				.s32(-1);
			body.byte(WASM.catch).u32(module.depthTag).byte(WASM.i32Const)
				.s32(-2);
			body.byte(WASM.end).byte(WASM.return);
		}
		body.byte(WASM.end);
	}
	body.byte(WASM.i32Const).s32(-1);
	return body;
}

export interface KernelInfo {
	module: string;
	path: number[];
	/** the function's line in its source */
	line: number;
	/** the local variable it's assigned to, if any */
	name: string | undefined;
	/** index in the function table, from where kernels.wasm's entries start */
	slot: number;
}

export interface Compiled {
	kernels: KernelInfo[];
	/** the prototypes with kernels */
	protos: Set<Proto>;
}

function addKernel(kernels: Map<ProtoNode, Kernel>, module: string, candidate: Candidate): void {
	const { node, upvalues } = candidate;
	kernels.set(node, { id: kernels.size, module, node, proto: node.proto, upvalues, blocks: basicBlocks(node.proto.code), specs: [] });
}

/** Finds and compiles the kernels in the given chunks' functions into module, adding their entries to table. */
export function compileKernels(chunks: Map<string, Proto>, module: Module, table: number[]): Compiled {
	const kernels = new Map<ProtoNode, Kernel>();
	for (const [name, main] of chunks) {
		for (const candidate of findCandidates(main)) {
			addKernel(kernels, name, candidate);
		}
	}
	const specs: Spec[] = [];
	const specFor = (kernel: Kernel, params: Kind[]): Spec => {
		let spec = kernel.specs.find(other => other.params.join('') === params.join(''));
		if (!spec) {
			spec = { kernel, params, ret: 'bot' };
			if (kernel.specs.length >= MAX_SPECS) {
				spec.failed = 'too many specializations';
			}
			kernel.specs.push(spec);
			specs.push(spec);
		}
		return spec;
	};
	for (const kernel of kernels.values()) {
		for (const params of paramCombos(kernel.proto.numparams)) {
			specFor(kernel, params);
		}
	}

	// infer types and result types together, until no result type changes
	module.dry = true;
	let changed = true;
	while (changed) {
		changed = false;
		for (const spec of specs) {
			if (spec.failed) {
				continue;
			}
			const count = specs.length;
			try {
				const analysis = new SpecCompiler(spec, module, kernels, specFor).analyze();
				spec.analysis = analysis;
				const ret = joinRet(spec.ret, analysis.ret);
				if (ret !== spec.ret) {
					spec.ret = ret;
					changed = true;
				}
			} catch (error) {
				if (!(error instanceof Unsupported)) {
					throw error;
				}
				spec.failed = error.message;
				changed = true;
			}
			if (specs.length !== count) {
				changed = true;
			}
		}
	}
	// a specialization fails with what it calls, and with a result it can't represent or a graph it can't structure
	changed = true;
	while (changed) {
		changed = false;
		for (const spec of specs) {
			if (spec.failed) {
				continue;
			}
			let reason: string | undefined;
			if (spec.ret === 'top') {
				reason = 'results of different types';
			} else if ([...(spec.analysis?.callees ?? [])].some(callee => callee.failed)) {
				reason = 'calls a failed specialization';
			} else if (spec.analysis) {
				spec.shape = structure(spec.analysis.successors);
				if (!spec.shape) {
					reason = 'irreducible control flow';
				}
			}
			if (!reason) {
				continue;
			}

			spec.failed = reason;
			changed = true;
		}
	}
	module.dry = false;

	const live = kernels.values().filter(kernel => kernel.specs.some(spec => !spec.failed && paramCombos(kernel.proto.numparams).some(params => params.join('') === spec.params.join('')))).toArray();
	if (live.length === 0) {
		return { kernels: [], protos: new Set() };
	}
	for (const spec of specs) {
		if (!spec.failed) {
			spec.index = module.reserve();
		}
	}
	for (const spec of specs) {
		if (spec.failed || !spec.analysis || !spec.shape || spec.index === undefined) {
			continue;
		}
		const compiler = new SpecCompiler(spec, module, kernels, specFor);
		const body = compiler.emit(spec.analysis, spec.shape);
		const params: ValType[] = [...spec.params.flatMap(kind => wasmTypes(kind)), I32];
		module.define(spec.index, { params, results: wasmTypes(spec.ret) }, body);
	}
	const entryType: FuncType = { params: [I32, I32, I32], results: [I32] };
	const infos: KernelInfo[] = [];
	for (const kernel of live) {
		const body = entryFunction(kernel, module, (params) => {
			const spec = kernel.specs.find(other => other.params.join('') === params.join(''));
			return spec && !spec.failed ? spec : undefined;
		});
		table.push(module.add(entryType, body));
		infos.push({ module: kernel.module, path: kernel.node.path, line: kernel.proto.linedefined, name: functionName(kernel.node), slot: table.length - 1 });
	}
	return { kernels: infos, protos: new Set(live.map(kernel => kernel.proto)) };
}

