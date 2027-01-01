// Finds kernel candidates: Lua functions whose instructions only do numeric work and call other candidates held in
// local variables that are never reassigned.
import {
	OP,
	decode,
	isArithmetic,
	isTest,
	jumpTarget,
	writes,
} from './opcodes.js';

import type { Constant, Proto } from './bytecode.js';

export interface ProtoNode {
	proto: Proto;
	/** Indices into nested prototypes from the main function. */
	path: number[];
	parent: ProtoNode | undefined;
}

/** What a kernel's upvalue always holds. */
export type UpvalueValue =
	| { kind: 'function'; node: ProtoNode; }
	| { kind: 'number'; constant: Extract<Constant, { type: 'integer' | 'float'; }>; };

export interface Candidate {
	node: ProtoNode;
	/** Upvalues the function reads, by index. */
	upvalues: Map<number, UpvalueValue>;
}

const VARARG_FLAGS = 0x03;

function walk(proto: Proto, path: number[], parent: ProtoNode | undefined, out: ProtoNode[]): void {
	const node = { proto, path, parent };
	out.push(node);
	for (const [index, child] of proto.protos.entries()) {
		walk(child, [...path, index], node, out);
	}
}

/** Every prototype in a chunk, with where it is. */
export function protoNodes(main: Proto): ProtoNode[] {
	const out: ProtoNode[] = [];
	walk(main, [], undefined, out);
	return out;
}

const SIMPLE = new Set<number>([
	OP.MOVE,
	OP.LOADI,
	OP.LOADF,
	OP.LOADFALSE,
	OP.LFALSESKIP,
	OP.LOADTRUE,
	OP.LOADNIL,
	OP.UNM,
	OP.BNOT,
	OP.NOT,
	// kernels make no closures, so have no upvalues to close; a goto also leaves a dead CLOSE as a placeholder
	OP.CLOSE,
	OP.JMP,
	OP.CALL,
	OP.RETURN0,
	OP.RETURN1,
	OP.FORLOOP,
	OP.FORPREP,
]);

function isLoadableConstant(constant: Constant | undefined): boolean {
	return constant !== undefined && constant.type !== 'string';
}

// Whether every instruction is one a kernel can run, leaving upvalues to resolveUpvalue
function kernelShaped(proto: Proto): boolean {
	if ((proto.flag & VARARG_FLAGS) !== 0) {
		return false;
	}
	const { code } = proto;
	for (let pc = 0; pc < code.length; pc++) {
		const i = decode(code[pc] ?? 0);
		if (SIMPLE.has(i.op) || i.op === OP.GETUPVAL) {
			continue;
		}
		if (isArithmetic(i.op)) {
			// the metamethod fallback that follows; kernels abandon the call instead
			const next = decode(code[pc + 1] ?? 0).op;
			if (!([OP.MMBIN, OP.MMBINI, OP.MMBINK] as number[]).includes(next)) {
				return false;
			}
			if (i.op >= OP.ADDK && i.op <= OP.BXORK && proto.constants[i.c]?.type !== 'integer' && proto.constants[i.c]?.type !== 'float') {
				return false;
			}
			pc++;
			continue;
		}
		if (isTest(i.op)) {
			if (decode(code[pc + 1] ?? 0).op !== OP.JMP) {
				return false;
			}
			continue;
		}
		switch (i.op) {
			case OP.LOADK: {
				if (!isLoadableConstant(proto.constants[i.bx])) {
					return false;
				}
				break;
			}
			case OP.LOADKX: {
				// the constant's index is the following EXTRAARG's Ax
				if (!isLoadableConstant(proto.constants[(code[pc + 1] ?? 0) >>> 7])) {
					return false;
				}
				pc++;
				break;
			}
			case OP.TAILCALL: {
				// k: upvalues to close; C: a vararg caller's frame to fix up
				if (i.k || i.c !== 0) {
					return false;
				}
				break;
			}
			case OP.RETURN: {
				if (i.k || i.c !== 0) {
					return false;
				}
				break;
			}
			default: {
				return false;
			}
		}
	}
	return true;
}

// The register each local variable lives in: the number of variables active where it starts
function registerOf(proto: Proto, index: number): number {
	const variable = proto.locals[index];
	if (!variable) {
		return -1;
	}
	let register = 0;
	for (let nth = 0; nth < index; nth++) {
		const other = proto.locals[nth];
		if (other && other.startpc <= variable.startpc && variable.startpc < other.endpc) {
			register++;
		}
	}
	return register;
}

export function closurePcs(parent: Proto, childIndex: number): number[] {
	const pcs: number[] = [];
	for (let pc = 0; pc < parent.code.length; pc++) {
		const i = decode(parent.code[pc] ?? 0);
		if (i.op === OP.CLOSURE && i.bx === childIndex) {
			pcs.push(pc);
		}
	}
	return pcs;
}

// Whether a function, or one nested in it, may assign the upvalue 'index'
function assignsUpvalue(proto: Proto, index: number): boolean {
	for (let pc = 0; pc < proto.code.length; pc++) {
		const i = decode(proto.code[pc] ?? 0);
		if (i.op === OP.SETUPVAL && i.b === index) {
			return true;
		}
	}
	return proto.protos.some(child => child.upvalues.some((upvalue, nth) => !upvalue.instack && upvalue.idx === index && assignsUpvalue(child, nth)));
}

function closureValue(node: ProtoNode, childIndex: number, nodes: ProtoNode[]): UpvalueValue | undefined {
	const child = nodes.find(other => other.parent === node && other.path.at(-1) === childIndex);
	return child ? { kind: 'function', node: child } : undefined;
}

// The pcs in [from, to) that write the register
function writtenIn(proto: Proto, register: number, from: number, to: number): number[] {
	const pcs: number[] = [];
	for (let pc = from; pc < to; pc++) {
		const range = writes(proto.code, pc);
		if (range && range[0] <= register && register <= range[1]) {
			pcs.push(pc);
		}
	}
	return pcs;
}

// Whether a jump from outside [from, to) lands in (from, to]
function jumpsInto(proto: Proto, from: number, to: number): boolean {
	for (let pc = 0; pc < proto.code.length; pc++) {
		const target = jumpTarget(proto.code, pc);
		if (target !== undefined && target > from && target <= to && (pc < from || pc >= to)) {
			return true;
		}
	}
	return false;
}

// Whether a function that captures the register, made in [from, to), may assign it
function capturesAssign(proto: Proto, register: number, from: number, to: number): boolean {
	for (const [index, child] of proto.protos.entries()) {
		const captured = child.upvalues.some((upvalue, nth) => upvalue.instack && upvalue.idx === register && assignsUpvalue(child, nth));
		if (captured && closurePcs(proto, index).some(pc => pc >= from && pc < to)) {
			return true;
		}
	}
	return false;
}

// The function in `local f; f = function ... end`, as for recursion: the variable starts nil and gets one function
// before anything captures it, along a path with no branches, so a closure that captures it only ever sees the function
function forwardDeclared(node: ProtoNode, variableIndex: number, nodes: ProtoNode[]): UpvalueValue | undefined {
	const { proto } = node;
	const variable = proto.locals[variableIndex];
	const register = registerOf(proto, variableIndex);
	const nil = decode(proto.code[(variable?.startpc ?? 0) - 1] ?? 0);
	if (!variable || nil.op !== OP.LOADNIL || register < nil.a || register > nil.a + nil.b) {
		return undefined;
	}
	const initPc = variable.startpc - 1;
	const assigned = writtenIn(proto, register, variable.startpc, variable.endpc);
	const pc = assigned[0];
	if (pc === undefined || assigned.length > 1) {
		return undefined;
	}
	// the function, made in place or into a temporary and moved
	let madeAt = pc;
	const write = decode(proto.code[pc] ?? 0);
	if (write.op === OP.MOVE && decode(proto.code[pc - 1] ?? 0).a === write.b) {
		madeAt = pc - 1;
	}
	const made = decode(proto.code[madeAt] ?? 0);
	if (made.op !== OP.CLOSURE) {
		return undefined;
	}
	for (let at = initPc; at < pc; at++) {
		if (jumpTarget(proto.code, at) !== undefined) {
			return undefined;
		}
	}
	if (jumpsInto(proto, initPc, pc) || capturesAssign(proto, register, initPc, variable.endpc)) {
		return undefined;
	}
	// a closure made before the assignment would see nil
	for (const [index, child] of proto.protos.entries()) {
		const captures = child.upvalues.some(upvalue => upvalue.instack && upvalue.idx === register);
		if (captures && closurePcs(proto, index).some(at => at >= initPc && at < madeAt)) {
			return undefined;
		}
	}
	return closureValue(node, made.bx, nodes);
}

// The value a local variable keeps for its whole life: assigned once, by the instruction just before its scope
function constantLocal(node: ProtoNode, variableIndex: number, nodes: ProtoNode[]): UpvalueValue | undefined {
	const { proto } = node;
	const variable = proto.locals[variableIndex];
	if (!variable) {
		return undefined;
	}
	const register = registerOf(proto, variableIndex);
	// variables starting together were initialized in order, so later ones' initializers come after this one's
	const later = proto.locals.filter((other, nth) => nth !== variableIndex && other.startpc === variable.startpc && registerOf(proto, nth) > register).length;
	const initPc = variable.startpc - 1 - later;
	if (initPc < 0) {
		return undefined;
	}
	const init = decode(proto.code[initPc] ?? 0);
	if (init.a !== register || init.op === OP.LOADNIL) {
		return forwardDeclared(node, variableIndex, nodes);
	}
	let value: UpvalueValue | undefined;
	if (init.op === OP.CLOSURE) {
		value = closureValue(node, init.bx, nodes);
	} else if (init.op === OP.LOADI) {
		value = { kind: 'number', constant: { type: 'integer', value: BigInt(init.sbx) } };
	} else if (init.op === OP.LOADF) {
		value = { kind: 'number', constant: { type: 'float', value: init.sbx } };
	} else if (init.op === OP.LOADK) {
		const constant = proto.constants[init.bx];
		if (constant?.type === 'integer' || constant?.type === 'float') {
			value = { kind: 'number', constant };
		}
	}
	if (!value) {
		return undefined;
	}
	if (writtenIn(proto, register, initPc + 1, variable.endpc).length > 0 || jumpsInto(proto, initPc, variable.startpc)) {
		return undefined;
	}
	return capturesAssign(proto, register, initPc, variable.endpc) ? undefined : value;
}

function sameValue(left: UpvalueValue, right: UpvalueValue): boolean {
	if (left.kind === 'function' && right.kind === 'function') {
		return left.node === right.node;
	}
	if (left.kind === 'number' && right.kind === 'number') {
		return left.constant.type === right.constant.type && left.constant.value === right.constant.value;
	}
	return false;
}

// What the local variable in 'register' holds wherever the closures at pcs are made
function localValue(parent: ProtoNode, register: number, pcs: number[], nodes: ProtoNode[]): UpvalueValue | undefined {
	let result: UpvalueValue | undefined;
	for (const pc of pcs) {
		// the variable in that register where the closure is made; a function's own variable starts just after it
		const variableIndex = parent.proto.locals.findIndex((variable, nth) => variable.startpc - 1 <= pc && pc < variable.endpc && registerOf(parent.proto, nth) === register
			&& (variable.startpc <= pc || decode(parent.proto.code[pc] ?? 0).a === register));
		const value = variableIndex === -1 ? undefined : constantLocal(parent, variableIndex, nodes);
		if (!value || (result && !sameValue(result, value))) {
			return undefined;
		}
		result = value;
	}
	return result;
}

/** What upvalue 'index' of a function always holds, if that can be shown from the code. */
export function resolveUpvalue(node: ProtoNode, index: number, nodes: ProtoNode[]): UpvalueValue | undefined {
	let current = node;
	let upvalueIndex = index;
	// an upvalue of the enclosing function: follow it out to the function whose local variable it is
	for (;;) {
		const parent = current.parent;
		const upvalue = current.proto.upvalues[upvalueIndex];
		const childIndex = current.path.at(-1);
		if (!parent || !upvalue || childIndex === undefined) {
			return undefined;
		}
		const pcs = closurePcs(parent.proto, childIndex);
		if (pcs.length === 0) {
			return undefined;
		}
		if (upvalue.instack) {
			return localValue(parent, upvalue.idx, pcs, nodes);
		}
		current = parent;
		upvalueIndex = upvalue.idx;
	}
}

/** The name of the local variable a function is assigned to where it's made, if any. */
export function functionName(node: ProtoNode): string | undefined {
	const parent = node.parent?.proto;
	const index = node.path.at(-1);
	if (!parent || index === undefined) {
		return undefined;
	}
	for (let pc of closurePcs(parent, index)) {
		let register = decode(parent.code[pc] ?? 0).a;
		// made into a temporary, then assigned
		const next = decode(parent.code[pc + 1] ?? 0);
		if (next.op === OP.MOVE && next.b === register) {
			register = next.a;
			pc++;
		}
		const variable = parent.locals.find((local, nth) => local.startpc <= pc + 1 && pc + 1 < local.endpc && registerOf(parent, nth) === register);
		if (variable?.name) {
			return variable.name;
		}
	}
	return undefined;
}

/** The functions in a chunk that may become kernels, with what their upvalues hold. */
export function findCandidates(main: Proto): Candidate[] {
	const nodes = protoNodes(main);
	const candidates = new Map<ProtoNode, Candidate>();
	for (const node of nodes) {
		if (!kernelShaped(node.proto)) {
			continue;
		}
		const upvalues = new Map<number, UpvalueValue>();
		let resolved = true;
		for (const word of node.proto.code) {
			const i = decode(word);
			if (i.op !== OP.GETUPVAL || upvalues.has(i.b)) {
				continue;
			}
			const value = resolveUpvalue(node, i.b, nodes);
			if (!value) {
				resolved = false;
				break;
			}
			upvalues.set(i.b, value);
		}
		if (resolved) {
			candidates.set(node, { node, upvalues });
		}
	}
	// a candidate may only call candidates
	let changed = true;
	while (changed) {
		changed = false;
		for (const [node, candidate] of candidates) {
			for (const value of candidate.upvalues.values()) {
				if (value.kind === 'function' && !candidates.has(value.node)) {
					candidates.delete(node);
					changed = true;
					break;
				}
			}
		}
	}
	return candidates.values().toArray();
}
