// Lua 5.5 instructions (lopcodes.h): opcode numbers and argument fields.

export const OP = {
	MOVE: 0,
	LOADI: 1,
	LOADF: 2,
	LOADK: 3,
	LOADKX: 4,
	LOADFALSE: 5,
	LFALSESKIP: 6,
	LOADTRUE: 7,
	LOADNIL: 8,
	GETUPVAL: 9,
	SETUPVAL: 10,
	GETTABUP: 11,
	GETTABLE: 12,
	GETI: 13,
	GETFIELD: 14,
	SETTABUP: 15,
	SETTABLE: 16,
	SETI: 17,
	SETFIELD: 18,
	NEWTABLE: 19,
	SELF: 20,
	ADDI: 21,
	ADDK: 22,
	SUBK: 23,
	MULK: 24,
	MODK: 25,
	POWK: 26,
	DIVK: 27,
	IDIVK: 28,
	BANDK: 29,
	BORK: 30,
	BXORK: 31,
	SHLI: 32,
	SHRI: 33,
	ADD: 34,
	SUB: 35,
	MUL: 36,
	MOD: 37,
	POW: 38,
	DIV: 39,
	IDIV: 40,
	BAND: 41,
	BOR: 42,
	BXOR: 43,
	SHL: 44,
	SHR: 45,
	MMBIN: 46,
	MMBINI: 47,
	MMBINK: 48,
	UNM: 49,
	BNOT: 50,
	NOT: 51,
	LEN: 52,
	CONCAT: 53,
	CLOSE: 54,
	TBC: 55,
	JMP: 56,
	EQ: 57,
	LT: 58,
	LE: 59,
	EQK: 60,
	EQI: 61,
	LTI: 62,
	LEI: 63,
	GTI: 64,
	GEI: 65,
	TEST: 66,
	TESTSET: 67,
	CALL: 68,
	TAILCALL: 69,
	RETURN: 70,
	RETURN0: 71,
	RETURN1: 72,
	FORLOOP: 73,
	FORPREP: 74,
	TFORPREP: 75,
	TFORCALL: 76,
	TFORLOOP: 77,
	SETLIST: 78,
	CLOSURE: 79,
	VARARG: 80,
	ERRNNIL: 82,
	VARARGPREP: 83,
	EXTRAARG: 84,
} as const;

export interface Instruction {
	op: number;
	a: number;
	b: number;
	c: number;
	k: boolean;
	bx: number;
	/** signed B and C, for immediate operands */
	sb: number;
	sc: number;
	sbx: number;
	sj: number;
}

export function decode(word: number): Instruction {
	const bx = word >>> 15;
	return {
		op: word & 0x7F,
		a: (word >>> 7) & 0xFF,
		k: ((word >>> 15) & 1) === 1,
		b: (word >>> 16) & 0xFF,
		c: (word >>> 24) & 0xFF,
		bx,
		sb: ((word >>> 16) & 0xFF) - 127,
		sc: ((word >>> 24) & 0xFF) - 127,
		sbx: bx - 65535,
		sj: (word >>> 7) - 16_777_215,
	};
}

export function isArithmetic(op: number): boolean {
	return (op >= OP.ADDI && op <= OP.SHR);
}

export function isTest(op: number): boolean {
	return (op >= OP.EQ && op <= OP.TESTSET);
}

/** The registers an instruction may write, as [first, last], with last Infinity for "up to the top". */
export function writes(code: Uint32Array, pc: number): [number, number] | undefined {
	const i = decode(code[pc] ?? 0);
	switch (i.op) {
		case OP.LOADNIL: {
			return [i.a, i.a + i.b];
		}
		case OP.SELF: {
			return [i.a, i.a + 1];
		}
		case OP.CALL:
		case OP.TFORCALL:
		case OP.VARARG: {
			// the callee's frame lives above the function slot too
			return [i.a, Infinity];
		}
		case OP.FORPREP:
		case OP.FORLOOP: {
			return [i.a, i.a + 2];
		}
		case OP.TFORPREP: {
			return [i.a, i.a + 3];
		}
		case OP.SETUPVAL:
		case OP.SETTABUP: case OP.SETTABLE: case OP.SETI: case OP.SETFIELD:
		case OP.MMBIN: case OP.MMBINI: case OP.MMBINK:
		case OP.CLOSE: case OP.TBC:
		case OP.JMP:
		case OP.EQ: case OP.LT: case OP.LE: case OP.EQK: case OP.EQI:
		case OP.LTI: case OP.LEI: case OP.GTI: case OP.GEI: case OP.TEST:
		case OP.TAILCALL: case OP.RETURN: case OP.RETURN0: case OP.RETURN1:
		case OP.SETLIST: case OP.ERRNNIL: case OP.VARARGPREP: case OP.EXTRAARG: {
			return undefined;
		}
		default: {
			return [i.a, i.a];
		}
	}
}

/** Where an instruction may jump, besides the next instruction. */
export function jumpTarget(code: Uint32Array, pc: number): number | undefined {
	const i = decode(code[pc] ?? 0);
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
			return undefined;
		}
	}
}
