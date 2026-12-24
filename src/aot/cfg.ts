// Basic blocks of a function's bytecode, and the structure (dominators, loops, merge points) the compiler needs to turn
// its jumps into WebAssembly's blocks, loops and branches.
import {
	OP,
	decode,
	isArithmetic,
	isTest,
} from './opcodes.js';

// Instructions that leave the function
const ENDS = new Set<number>([OP.RETURN, OP.RETURN0, OP.RETURN1, OP.TAILCALL]);

export type Terminator =
	| { kind: 'goto'; to: number; }
	/** a test instruction at pc: 'taken' when the test is what its k expects, as the following jump runs */
	| { kind: 'test'; pc: number; taken: number; fall: number; }
	| { kind: 'forprep'; pc: number; enter: number; skip: number; }
	| { kind: 'forloop' | 'tforloop'; pc: number; again: number; exit: number; }
	| { kind: 'return'; pc: number; };

export interface Block {
	id: number;
	/** the pc it starts at */
	start: number;
	/** pcs of the block's instructions before its terminator; an arithmetic instruction stands for its MMBIN too */
	body: number[];
	term: Terminator;
}

function instructionLength(code: Uint32Array, pc: number): number {
	const op = decode(code[pc] ?? 0).op;
	if (isArithmetic(op) || op === OP.LOADKX || op === OP.NEWTABLE) {
		return 2;
	}
	if (op === OP.SETLIST && decode(code[pc] ?? 0).k) {
		return 2;
	}
	return 1;
}

/** Splits code into basic blocks, block 0 first. */
export function basicBlocks(code: Uint32Array): Block[] {
	const leaders = new Set<number>([0]);
	for (let pc = 0; pc < code.length; pc += instructionLength(code, pc)) {
		const i = decode(code[pc] ?? 0);
		const next = pc + instructionLength(code, pc);
		if (i.op === OP.JMP) {
			leaders.add(pc + 1 + i.sj);
			leaders.add(next);
		} else if (isTest(i.op) || i.op === OP.LFALSESKIP) {
			// the jump that follows a test gets its own block, which the test's taken branch goes to
			leaders.add(pc + 1);
			leaders.add(pc + 2);
		} else if (i.op === OP.FORPREP) {
			leaders.add(next);
			leaders.add(pc + i.bx + 2);
		} else if (i.op === OP.TFORPREP) {
			leaders.add(next);
			leaders.add(pc + 1 + i.bx);
		} else if (i.op === OP.FORLOOP || i.op === OP.TFORLOOP) {
			leaders.add(next);
			leaders.add(pc + 1 - i.bx);
		} else if (ENDS.has(i.op)) {
			leaders.add(next);
		}
	}
	const starts = [...leaders].filter(pc => pc < code.length).toSorted((left, right) => left - right);
	const blockAt = new Map(starts.map((pc, index) => [pc, index]));
	const target = (pc: number): number => {
		const id = blockAt.get(pc);
		if (id === undefined) {
			throw new Error(`jump to ${pc}, which starts no block`);
		}
		return id;
	};
	return starts.map((start, id) => {
		const end = starts[id + 1] ?? code.length;
		const body: number[] = [];
		for (let pc = start; pc < end; pc += instructionLength(code, pc)) {
			const i = decode(code[pc] ?? 0);
			if (i.op === OP.JMP) {
				return { id, start, body, term: { kind: 'goto', to: target(pc + 1 + i.sj) } };
			}
			if (isTest(i.op)) {
				return { id, start, body, term: { kind: 'test', pc, taken: target(pc + 1), fall: target(pc + 2) } };
			}
			if (i.op === OP.TFORPREP) {
				body.push(pc);
				return { id, start, body, term: { kind: 'goto', to: target(pc + 1 + i.bx) } };
			}
			if (i.op === OP.LFALSESKIP) {
				body.push(pc);
				return { id, start, body, term: { kind: 'goto', to: target(pc + 2) } };
			}
			if (i.op === OP.FORPREP) {
				return { id, start, body, term: { kind: 'forprep', pc, enter: target(pc + 1), skip: target(pc + i.bx + 2) } };
			}
			if (i.op === OP.FORLOOP || i.op === OP.TFORLOOP) {
				return { id, start, body, term: { kind: i.op === OP.FORLOOP ? 'forloop' : 'tforloop', pc, again: target(pc + 1 - i.bx), exit: target(pc + 1) } };
			}
			if (ENDS.has(i.op)) {
				return { id, start, body, term: { kind: 'return', pc } };
			}
			body.push(pc);
		}
		return { id, start, body, term: { kind: 'goto', to: target(end) } };
	});
}

/** The shape of a reducible control-flow graph, from its entry block. */
export interface Structure {
	/** reachable blocks in reverse postorder */
	order: number[];
	rpo: Map<number, number>;
	idom: Map<number, number>;
	/** dominator tree children */
	children: Map<number, number[]>;
	loopHeaders: Set<number>;
	/** blocks with more than one forward edge into them */
	merges: Set<number>;
}

/** Analyzes a graph given by each block's successors; undefined when it's irreducible. */
export function structure(successors: Map<number, number[]>, entry = 0): Structure | undefined {
	const order: number[] = [];
	const seen = new Set<number>();
	const visit = (block: number) => {
		seen.add(block);
		for (const next of successors.get(block) ?? []) {
			if (!seen.has(next)) {
				visit(next);
			}
		}
		order.push(block);
	};
	visit(entry);
	order.reverse();
	const rpo = new Map(order.map((block, index) => [block, index]));

	const predecessors = new Map<number, number[]>(order.map(block => [block, []]));
	for (const block of order) {
		for (const next of successors.get(block) ?? []) {
			predecessors.get(next)?.push(block);
		}
	}

	// Cooper, Harvey and Kennedy's iterative dominators
	const idom = new Map<number, number>([[entry, entry]]);
	const intersect = (first: number, second: number): number => {
		let left = first;
		let right = second;
		while (left !== right) {
			while ((rpo.get(left) ?? 0) > (rpo.get(right) ?? 0)) {
				left = idom.get(left) ?? entry;
			}
			while ((rpo.get(right) ?? 0) > (rpo.get(left) ?? 0)) {
				right = idom.get(right) ?? entry;
			}
		}
		return left;
	};
	let changed = true;
	while (changed) {
		changed = false;
		for (const block of order.slice(1)) {
			let candidate: number | undefined;
			for (const pred of predecessors.get(block) ?? []) {
				if (idom.has(pred)) {
					candidate = candidate === undefined ? pred : intersect(pred, candidate);
				}
			}
			if (candidate === undefined || idom.get(block) === candidate) {
				continue;
			}

			idom.set(block, candidate);
			changed = true;
		}
	}
	const dominates = (left: number, right: number): boolean => {
		let node = right;
		for (;;) {
			if (node === left) {
				return true;
			}
			if (node === entry) {
				return false;
			}
			node = idom.get(node) ?? entry;
		}
	};

	const children = new Map<number, number[]>(order.map(block => [block, []]));
	for (const block of order.slice(1)) {
		children.get(idom.get(block) ?? entry)?.push(block);
	}
	const loopHeaders = new Set<number>();
	const forwardIn = new Map<number, number>();
	for (const block of order) {
		for (const next of successors.get(block) ?? []) {
			if ((rpo.get(next) ?? 0) <= (rpo.get(block) ?? 0)) {
				// a backward edge must go to a loop header that dominates it, or the graph is irreducible
				if (!dominates(next, block)) {
					return undefined;
				}
				loopHeaders.add(next);
			} else {
				forwardIn.set(next, (forwardIn.get(next) ?? 0) + 1);
			}
		}
	}
	const merges = new Set([...forwardIn].filter(([, count]) => count > 1).map(([block]) => block));
	return { order, rpo, idom, children, loopHeaders, merges };
}
