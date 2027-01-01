// Predicts which Lua function each call calls, for baseline.ts to compile small ones in place of the call. A prediction
// is only a hint: compiled code checks the function it has before running what was compiled in place, so looking for
// likely definitions by name is enough.
import { closurePcs, resolveUpvalue } from './analyze.js';
import {
	OP,
	decode,
	isArithmetic,
	isTest,
	writes,
} from './opcodes.js';

import type { ProtoNode } from './analyze.js';
import type { Proto } from './bytecode.js';

/** The function each call is likely to call, by the call's pc. */
export type Calls = Map<number, ProtoNode>;

/** The call a function is compiled in place of, which tells what its parameters are. */
export interface Site {
	node: ProtoNode;
	pc: number;
	site?: Site;
}

const VARARG_FLAGS = 0x03;

// past this many instructions a function keeps its call
const MAX_INLINE_CODE = 48;

// The library functions compiled in place of a call, with how many arguments they may have
export const LIBRARY = new Map<string, number[]>([
	['type', [1]],
	['setmetatable', [2]],
	['math.floor', [1]],
	['math.ceil', [1]],
	['math.abs', [1]],
	['math.sqrt', [1]],
	['math.max', [2]],
	['math.min', [2]],
	['string.byte', [1, 2]],
]);


// library functions that are called at most once for a whole loop or an error
const RARE = new Set(['error', 'ipairs', 'pairs']);

const INLINABLE = new Set<number>([
	OP.MOVE,
	OP.LOADI,
	OP.LOADF,
	OP.LOADK,
	OP.LOADFALSE,
	OP.LFALSESKIP,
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
	OP.NEWTABLE,
	OP.SELF,
	OP.UNM,
	OP.BNOT,
	OP.NOT,
	OP.LEN,
	OP.CONCAT,
	OP.JMP,
	OP.CALL,
	OP.TAILCALL,
	OP.RETURN,
	OP.RETURN0,
	OP.RETURN1,
	OP.SETLIST,
	OP.FORPREP,
	OP.FORLOOP,
	OP.TFORPREP,
	OP.TFORCALL,
	OP.TFORLOOP,
	OP.CLOSE,
	// what follows an arithmetic instruction or NEWTABLE
	OP.MMBIN,
	OP.MMBINI,
	OP.MMBINK,
	OP.EXTRAARG,
]);

function hasLoop({ code }: Proto): boolean {
	return code.some((word) => {
		const { op, sj } = decode(word);
		return op === OP.FORLOOP || op === OP.TFORLOOP || (op === OP.JMP && sj < 0);
	});
}

// Whether a function can be compiled in place of a call: it's small, and has no closures or varargs
function isInlinable({ code, flag }: Proto): boolean {
	if (code.length > MAX_INLINE_CODE || (flag & VARARG_FLAGS) !== 0) {
		return false;
	}
	return code.every((word) => {
		const { op, b, c } = decode(word);
		if (op === OP.RETURN) {
			return c === 0 && b !== 0;
		}
		return INLINABLE.has(op) || isArithmetic(op) || isTest(op);
	});
}

const REGISTER_B = new Set<number>([
	OP.MOVE,
	OP.GETTABLE,
	OP.GETI,
	OP.GETFIELD,
	OP.SETTABLE,
	OP.SELF,
	OP.UNM,
	OP.BNOT,
	OP.NOT,
	OP.LEN,
	OP.EQ,
	OP.LT,
	OP.LE,
	OP.TESTSET,
]);
const STORES = new Set<number>([OP.SETTABUP, OP.SETTABLE, OP.SETI, OP.SETFIELD]);

/** An inlinable function's instruction with its registers moved up by 'by', to where its frame would have them. */
export function moveRegisters(word: number, by: number): number {
	const { op, k } = decode(word);
	if (op === OP.JMP || op === OP.EXTRAARG) {
		return word;
	}
	let moved = word;
	if (op !== OP.SETTABUP) {
		moved += by << 7;
	}
	if (REGISTER_B.has(op) || isArithmetic(op)) {
		moved += by << 16;
	}
	if (op === OP.GETTABLE || (op >= OP.ADD && op <= OP.SHR) || (STORES.has(op) && !k)) {
		moved += by * (2 ** 24);
	}
	return moved >>> 0;
}

// The pc of the last instruction before 'pc' to write a register, if any
function lastWrite({ code }: Proto, register: number, pc: number): number | undefined {
	for (let at = pc - 1; at >= 0; at--) {
		const [first, last] = writes(code, at) ?? [0, -1];
		if (register >= first && register <= last) {
			return at;
		}
	}
	return undefined;
}

function stringConstant(proto: Proto, index: number): string | undefined {
	const constant = proto.constants[index];
	return constant?.type === 'string' ? constant.value : undefined;
}

// Whether an upvalue is _ENV, whose fields are the globals: the main chunk's only one
function isEnvironment(node: ProtoNode, index: number): boolean {
	let at = index;
	for (let current = node; current.parent; current = current.parent) {
		const upvalue = current.proto.upvalues[at];
		if (!upvalue || upvalue.instack) {
			return false;
		}
		at = upvalue.idx;
	}
	return true;
}

/**
 * The name of the library function that's likely in a register before an instruction, such as math.floor: looked up there,
 * or kept in a local variable of this function or one around it.
 */
export function libraryName(node: ProtoNode, register: number, before: number): string | undefined {
	const { proto, parent, path } = node;
	let pc = lastWrite(proto, register, before);
	while (pc !== undefined && decode(proto.code[pc] ?? 0).op === OP.MOVE) {
		pc = lastWrite(proto, decode(proto.code[pc] ?? 0).b, pc);
	}
	if (pc === undefined) {
		return undefined;
	}
	const { op, b, c } = decode(proto.code[pc] ?? 0);
	switch (op) {
		case OP.GETTABUP: {
			return isEnvironment(node, b) ? stringConstant(proto, c) : undefined;
		}
		case OP.GETFIELD: {
			return `${libraryName(node, b, pc)}.${stringConstant(proto, c)}`;
		}
		case OP.SELF: {
			return `string.${stringConstant(proto, c)}`;
		}
		case OP.GETUPVAL: {
			const upvalue = proto.upvalues[b];
			const made = parent && closurePcs(parent.proto, path.at(-1) ?? -1)[0];
			return parent && upvalue?.instack && made !== undefined ? libraryName(parent, upvalue.idx, made) : undefined;
		}
		default: {
			return undefined;
		}
	}
}

/** Finds the functions calls are likely to call, among all a project's modules. */
export class CallPredictor {
	// functions by the field or global they're assigned to, as in function Account:deposit()
	readonly #named = new Map<string, ProtoNode[]>();
	readonly #children = new Map<Proto, ProtoNode>();

	// the functions of each function's module
	readonly #modules = new Map<ProtoNode, ProtoNode[]>();

	constructor(modules: ProtoNode[][]) {
		for (const nodes of modules) {
			for (const node of nodes) {
				this.#children.set(node.proto, node);
				this.#modules.set(node, nodes);
			}
			for (const { proto } of nodes) {
				this.#collectNamed(proto);
			}
		}
	}

	#collectNamed(proto: Proto): void {
		for (const [pc, word] of proto.code.entries()) {
			const { op, b, c, k } = decode(word);
			if ((op !== OP.SETFIELD && op !== OP.SETTABUP) || k) {
				continue;
			}
			const name = stringConstant(proto, b);
			const made = this.#closureIn(proto, c, pc);
			if (name === undefined || !made) {
				continue;
			}
			this.#named.set(name, [...(this.#named.get(name) ?? []), made]);
		}
	}

	#closureIn(proto: Proto, register: number, pc: number): ProtoNode | undefined {
		const at = lastWrite(proto, register, pc);
		if (at === undefined) {
			return undefined;
		}
		const { op, b, bx } = decode(proto.code[at] ?? 0);
		if (op === OP.MOVE) {
			return this.#closureIn(proto, b, at);
		}
		const child = op === OP.CLOSURE ? proto.protos[bx] : undefined;
		return child && this.#children.get(child);
	}

	// The one function with a name, or the one in the same module
	#byName(name: string | undefined, { node }: Site): ProtoNode | undefined {
		const all = this.#named.get(name ?? '') ?? [];
		if (all.length <= 1) {
			return all[0];
		}
		const near = all.filter(made => this.#modules.get(node)?.includes(made));
		return near.length === 1 ? near[0] : undefined;
	}

	// The function that's likely in a register before an instruction, which is that of the call 'at'
	#functionIn(register: number, at: Site): ProtoNode | undefined {
		const { node, pc: before, site } = at;
		const { proto } = node;
		const pc = lastWrite(proto, register, before);
		if (pc === undefined) {
			const call = site && decode(site.node.proto.code[site.pc] ?? 0);
			if (!call || register >= proto.numparams || register + 1 >= call.b) {
				return undefined;
			}
			return this.#functionIn(call.a + 1 + register, site);
		}
		const { op, b, c, bx } = decode(proto.code[pc] ?? 0);
		switch (op) {
			case OP.MOVE: {
				return this.#functionIn(b, { ...at, pc });
			}
			case OP.CLOSURE: {
				const child = proto.protos[bx];
				return child && this.#children.get(child);
			}
			case OP.GETUPVAL: {
				const value = resolveUpvalue(node, b, this.#modules.get(node) ?? []);
				return value?.kind === 'function' ? value.node : undefined;
			}
			case OP.SELF:
			case OP.GETFIELD:
			case OP.GETTABUP: {
				return this.#byName(stringConstant(proto, c), at);
			}
			default: {
				return undefined;
			}
		}
	}

	// Whether the calls a function makes can be compiled in place too, or are of RARE. Any other needs the frame that
	// compiling the function in place saves, and a tail call the interpreter
	#hasOnlyCheapCalls(node: ProtoNode, site: Site): boolean {
		return node.proto.code.entries().every(([pc, word]) => {
			const { op, a, b } = decode(word);
			if (op !== OP.CALL && op !== OP.TAILCALL) {
				return true;
			}
			const name = libraryName(node, a, pc) ?? '';
			if (LIBRARY.get(name)?.includes(b - 1) || RARE.has(name)) {
				return true;
			}
			if (op === OP.TAILCALL) {
				return false;
			}
			const callee = this.#functionIn(a, { node, pc, site });
			return name === 'table.insert' || (callee !== undefined && isInlinable(callee.proto));
		});
	}

	// Whether compiling a function in place of a call is worth it: with a loop, the call costs little next to what the loop
	// does, unless it calls a function it's passed
	#isWorthInlining(node: ProtoNode, call: Site): boolean {
		const { proto } = node;
		if (!isInlinable(proto) || !this.#hasOnlyCheapCalls(node, call)) {
			return false;
		}
		if (!hasLoop(proto)) {
			return true;
		}
		const { a, b } = decode(call.node.proto.code[call.pc] ?? 0);
		return Array.from({ length: b - 1 }, (_, index) => this.#functionIn(a + 1 + index, call))
			.some(passed => passed && isInlinable(passed.proto));
	}

	/** The calls in a function that may be compiled in place. */
	calls(node: ProtoNode, site?: Site): Calls {
		const calls: Calls = new Map();
		for (const [pc, word] of node.proto.code.entries()) {
			const { op, a, b, c } = decode(word);
			// not one with as many arguments or results as there are
			if (op !== OP.CALL || b === 0 || c === 0) {
				continue;
			}
			const call = { node, pc, site };
			const callee = this.#functionIn(a, call);
			if (callee && this.#isWorthInlining(callee, call)) {
				calls.set(pc, callee);
			}
		}
		return calls;
	}
}
