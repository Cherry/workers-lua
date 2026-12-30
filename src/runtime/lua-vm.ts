// Hosts the Lua VM (csrc/bridge.c): instantiates the wasm module and implements the bridge's side of value passing.
import { chunkHash, readManifest } from './aot.js';
import {
	Reader,
	TooDeepError,
	Writer,
	setOwn,
} from './codec.js';
import { ENOSYS, createWasi } from './wasi.js';

import type { AotManifest } from './aot.js';
import type { CodecHost } from './codec.js';

type Exports = {
	memory: WebAssembly.Memory;
	__stack_pointer: WebAssembly.Global<'i32'>;
	_initialize(): void;
	wl_malloc(size: number): number;
	wl_free(ptr: number): void;
	wl_init(): void;
	wl_preload(name: number, nameLength: number, source: number, sourceLength: number, chunkName: number, binary: number): number;
	wl_global(name: number): void;
	wl_thread_start(ref: number, nargs: number, inline: number): number;
	wl_scrub(): void;
	wl_thread_started(): number;
	wl_thread_resume(tid: number, nargs: number, inline: number): number;
	wl_thread_drop(tid: number): void;
	wl_unref(ref: number): void;
	wl_scratch(): number;
	wl_reseed(n1: number, n2: number): void;
	wl_build_id(): number;
	wl_aot_attach(name: number, nameLength: number, path: number, depth: number, slot: number): number;
	wl_base_attach(name: number, nameLength: number, path: number, depth: number, slot: number): number;
	wl_aot_runs(): number;
	wl_base_runs(): number;
	wl_aot_fmod(a: number, b: number): number;
	wl_aot_pow(a: number, b: number): number;
	__indirect_function_table: WebAssembly.Table;
};

type Imports = Record<string, (...args: never[]) => unknown>;

/**
 * What a snapshot logs, in order: calls into the VM and what they returned, and the host calls the VM made meanwhile,
 * with what they read from memory (in place of pointers) and what they were about to write to it
 */
type Event =
	| ['call', string, unknown[]]
	| ['return', unknown]
	| ['import', string, unknown[], unknown]
	| ['result', unknown];

const SNAPSHOT_MAGIC = 0x53_4C_57_55;
// Unchanged runs shorter than a range's header stay inside the range
const SNAPSHOT_GAP = 8;

/** Options for a VM that records a snapshot, or starts from one. */
export interface LuaVMOptions {
	/** Prepares the VM for record() and snapshot(), with this seed for string hashes. */
	record?: { seed: number; };
	/** A snapshot() to start from instead of booting: make the same calls that recorded it, then call live(). */
	snapshot?: Uint8Array;
	/** The project's compiled Lua functions, kernels.wasm, attached to the bytecode they were compiled from as it loads. */
	kernels?: WebAssembly.Module;
}

/** A snapshot that doesn't replay as it was recorded, as when a global it read differs in this runtime. */
export class SnapshotMismatchError extends Error {
	constructor(message: string) {
		super(`The workers-lua snapshot doesn't match this runtime: ${message}`);
		this.name = 'SnapshotMismatchError';
	}
}

// JSON can't hold these numbers, which an event may carry
function encodeNumber(_key: string, value: unknown): unknown {
	if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
		return { number: Object.is(value, -0) ? '-0' : String(value) };
	}
	return value;
}

function decodeNumber(_key: string, value: unknown): unknown {
	if (typeof value === 'object' && value !== null && 'number' in value) {
		return Number(value.number);
	}
	return value;
}

// A copy of the exports with each function replaced, since wasm exports are frozen
function wrapFunctions(exports: Exports, wrap: (name: string, fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown): Exports {
	const wrapped: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(exports)) {
		if (typeof value === 'function') {
			wrapped[name] = wrap(name, value as (...args: unknown[]) => unknown);
		} else {
			wrapped[name] = value;
		}
	}
	return wrapped as Exports;
}

function same(left: unknown, right: unknown): boolean {
	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, index) => same(item, right[index]));
	}
	return Object.is(left ?? null, right ?? null);
}


// The size of the bridge's scratch buffer (SCRATCH_SIZE in csrc/bridge.c), and the longest string sure to fit as UTF-8
const SCRATCH_SIZE = 1024;
const SCRATCH_CHARS = Math.floor(SCRATCH_SIZE / 3);
// Strings up to this many bytes are decoded by hand, which beats TextDecoder's call overhead for ASCII
const SHORT_STRING = 32;
// an argument's place in the scratch buffer: its kind, then a number or a short string from 8 bytes (ARG_SLOT in
// csrc/bridge.c)
const ARG_SLOT = 40;
const ARG_SLOTS = Math.floor(SCRATCH_SIZE / ARG_SLOT);

// Value kinds, matching the enum in csrc/bridge.c
const JS_NIL = 0;
const JS_BOOLEAN = 1;
const JS_NUMBER = 2;
const JS_STRING = 3;
const JS_OBJECT = 4;
const JS_LUA_FUNCTION = 5;
const JS_THENABLE = 6;
const JS_FUNCTION = 7;
// the function Lua last read from the object, which it still holds
const JS_SAME = 8;
// a result handed to Lua without the stack, with its data above the low 8 bits (JS_INLINE in csrc/bridge.c)
const JS_INLINE = 0x10;
// refs and registry indexes past this don't fit above the kind in an i32 result
const INLINE_LIMIT = 2 ** 23;

// wl_thread_resume's results besides a count of returned values
const THREAD_WAITING = -1;
const THREAD_FAILED = -2;

const TYPE_OF = ['undefined', 'null', 'boolean', 'number', 'string', 'object', 'function', 'symbol', 'bigint'];

/** An error raised in Lua, with its Lua frames as its stack, in V8's format: "    at helper (src/main.lua:3)". */
export class LuaError extends Error {
	/** frames: the stack's lines after the message, each starting with a newline. */
	constructor(message: string, frames = '') {
		super(message);
		this.name = 'LuaError';
		this.stack = `LuaError: ${message}${frames}`;
	}
}

// V8 names a wasm frame by its module: wasm://wasm/1a2b in Node, the bundled file in workerd
const WASM_FRAME = /^\s+at .*:wasm-function\[/;

/**
 * What a failed Lua thread throws: a LuaError for a Lua error, or the JavaScript error it raised, with the Lua frames
 * it passed through in place of the wasm frames that ran them (or after its frames, for one from a rejected promise).
 */
function thrownFrom(error: unknown, frames: string): unknown {
	if (typeof error === 'string') {
		return new LuaError(error, frames);
	}
	if (!frames || !(error instanceof Error) || typeof error.stack !== 'string') {
		return error;
	}
	const lines = error.stack.split('\n');
	let start = lines.findIndex(line => WASM_FRAME.test(line));
	let end = start;
	if (start === -1) {
		start = lines.length;
		end = start;
	}
	while (end < lines.length && WASM_FRAME.test(lines[end] ?? '')) {
		end++;
	}
	lines.splice(start, end - start, ...frames.slice(1).split('\n'));
	try {
		error.stack = lines.join('\n');
	} catch {
		// a frozen error keeps the stack it has
	}
	return error;
}

type AnyFunction = (...args: unknown[]) => unknown;

// Whether a value is an object made by {} or Object.create(null); a proxy's getPrototypeOf may throw
function isPlainObject(value: unknown): boolean {
	const proto = Object.getPrototypeOf(value) as unknown;
	return proto === Object.prototype || proto === null;
}

/**
 * A FinalizationRegistry, which workerd has from compatibility date 2025-05-05 (or with enable_weak_ref): before that,
 * what it would release is kept for the isolate's life.
 */
export function finalizationRegistry<T>(cleanup: (held: T) => void): Pick<FinalizationRegistry<T>, 'register' | 'unregister'> {
	if (typeof FinalizationRegistry === 'undefined') {
		return { register() {}, unregister: () => false };
	}
	return new FinalizationRegistry(cleanup);
}

function isIterable(value: unknown): value is Iterable<unknown> {
	return typeof(value as { [Symbol.iterator]?: unknown; } | null)?.[Symbol.iterator] === 'function';
}

function typeOfIndex(value: unknown): number {
	if (value === null) {
		return 1;
	}
	return TYPE_OF.indexOf(typeof value);
}

// JavaScript arrays are indexed from 1 in Lua, as Lua's own are
function propertyKey(object: unknown, key: unknown): PropertyKey {
	if (Array.isArray(object) && typeof key === 'number') {
		return key - 1;
	}
	return key as PropertyKey;
}

export class LuaVM {
	#exports: Exports;
	readonly #stack: unknown[] = [];
	// host values Lua holds, by id, and ids Lua released for reuse: an array, as a Map churning ids was most of a call
	readonly #refs: unknown[] = [undefined];
	readonly #freeRefs: number[] = [];
	readonly #codecHost: CodecHost = {
		string: (bytes, start, length) => this.#decodeBytes(bytes, start, length),
		ref: id => this.#refs[id],
		luaFunction: registry => this.#wrapLuaFunction(registry),
		newRef: value => this.#newRef(value),
		luaFunctionOf: value => (typeof value === 'function' ? this.#luaFunctions.get(value as AnyFunction) : undefined),
		release: (ids) => {
			this.#release(ids);
		},
	};

	readonly #reader = new Reader(this.#codecHost);
	readonly #writer = new Writer(this.#codecHost);
	#view = new Uint8Array(0);
	#numberView = new DataView(new ArrayBuffer(0));
	readonly #codes: number[] = [];
	#scratch = 0;
	// whether #resume() is writing arguments to the scratch buffer
	#writingArgs = false;
	// whether the thread #resume() last resumed is waiting on a promise
	#waiting = false;
	// what a call into wasm threw, which leaves its state unknown, so the VM runs nothing more
	#broken: unknown;
	// the kernels.wasm manifest, and where its kernels start in the function table
	// what the build compiled, by where its functions start in the function table
	readonly #aot: { manifest: AotManifest; base: number; }[] = [];
	// property keys Lua has used, by the id it caches them under
	#keys: unknown[] = [];
	readonly #luaFunctions = new WeakMap<AnyFunction, number>();
	// collection isn't repeatable, so a snapshot keeps the refs it frees, which the replayed functions free once live
	readonly #finalizer = finalizationRegistry<number>((ref) => {
		if (this.#replay || this.#log) {
			this.#unrefs.push(ref);
		} else if (this.#broken === undefined) {
			this.#wasm.wl_unref(ref);
		}
	});

	readonly #unrefs: number[] = [];
	// Calls whose wait was collected: nothing can settle what the thread waits on (its request was cancelled, say), so
	// the thread is ended, closing its <close> variables, rather than kept for the isolate's life
	readonly #abandoned = finalizationRegistry<number>((tid) => {
		if (this.#broken !== undefined || this.#log || this.#replay) {
			return;
		}
		try {
			this.#exports.wl_thread_drop(tid);
		} catch {
			// the VM is marked broken, and nothing is there to take an error thrown from a finalizer
		}
	});

	readonly #encoder = new TextEncoder();
	// A leading U+FEFF is part of the Lua string.
	readonly #decoder = new TextDecoder('utf-8', { ignoreBOM: true });

	readonly #wasm: Exports;
	readonly #hostCalls: Imports;
	// recording: memory as instantiated, the log, and the first call a snapshot couldn't replay
	#initial: Uint8Array | undefined;
	#log: Event[] | undefined;
	#unreplayable: string | undefined;
	// replaying: the log and the next event in it
	#replay: Event[] | undefined;
	#cursor = 0;

	constructor(module: WebAssembly.Module, options: LuaVMOptions = {}) {
		this.#hostCalls = this.#imports();
		const imports: WebAssembly.Imports = {
			wasi_snapshot_preview1: createWasi(() => this.#exports.memory, { seed: options.record?.seed }),
			workers_lua: options.record ? this.#recorded(this.#hostCalls) : this.#hostCalls,
			// csrc/math.c's trigonometric functions
			Math: { sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan2: Math.atan2 },
		};
		// libc links in calls a Worker can't serve (files, directories), which fail as unsupported
		for (const { module: name, name: field } of WebAssembly.Module.imports(module)) {
			const namespace = imports[name] ??= {};
			namespace[field] ??= () => ENOSYS;
		}
		if (options.record) {
			imports.wasi_snapshot_preview1 = this.#guardedWasi(imports.wasi_snapshot_preview1 as Imports);
		}
		const instance = new WebAssembly.Instance(module, imports);
		this.#wasm = instance.exports as Exports;
		this.#exports = this.#checked(this.#wasm);
		// functions the build linked into lua.wasm, at the slots it gave them
		const linked = readManifest(module);
		if (linked) {
			this.#aot.push({ manifest: linked, base: 0 });
		}
		// function table entries aren't in memory, so a snapshot's VM links its kernels again
		const manifest = options.kernels ? readManifest(options.kernels) : undefined;
		if (options.kernels && manifest) {
			this.#aot.push({ manifest, base: this.#linkKernels(options.kernels, manifest) });
		}
		if (options.snapshot) {
			this.#restore(options.snapshot);
			return;
		}
		if (options.record) {
			this.#initial = new Uint8Array(this.#bytes());
			this.#exports = this.#recordedExports(this.#wasm);
		}
		this.#exports._initialize();
		this.#exports.wl_init();
		this.#scratch = this.#exports.wl_scratch();
	}

	// Exports that mark the VM broken when they throw, as they only do when wasm stopped partway
	#checked(exports: Exports): Exports {
		return wrapFunctions(exports, (_, fn) => (...args: unknown[]) => {
			try {
				return fn(...args);
			} catch (error) {
				this.#broken ??= error;
				throw error;
			}
		});
	}

	// Adds kernels.wasm's kernels to the function table, returning the index of the first
	#linkKernels(kernels: WebAssembly.Module, manifest: AotManifest): number {
		const table = this.#exports.__indirect_function_table;
		const count = Object.values(manifest.modules).reduce((sum, entry) => sum + entry.kernels.length, 0);
		const base = table.grow(count);
		// lua.wasm's own functions, not the ones that mark the VM broken, which would put JavaScript between them
		const { memory, wl_aot_fmod: fmod, wl_aot_pow: pow } = this.#wasm;
		new WebAssembly.Instance(kernels, { env: { memory, table, base, fmod, pow } });
		return base;
	}

	// Gives the module's functions what the build compiled for exactly this bytecode
	#attachKernels(name: string, nameBytes: Uint8Array, bytecode: Uint8Array): void {
		const hash = this.#aot.length > 0 ? chunkHash(bytecode) : undefined;
		for (const { manifest, base } of this.#aot) {
			const entry = manifest.modules[name];
			if (entry?.hash !== hash) {
				continue;
			}
			const namePtr = this.#copyIn(nameBytes);
			const attach = (entries: [number[], number][], fn: (name: number, length: number, path: number, depth: number, slot: number) => number) => {
				for (const [path, slot] of entries) {
					const indices = Int32Array.from(path);
					const pathPtr = this.#copyIn(new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength));
					fn(namePtr, nameBytes.length, pathPtr, path.length, base + slot);
					this.#exports.wl_free(pathPtr);
				}
			};
			attach(entry?.kernels ?? [], this.#exports.wl_aot_attach);
			attach(entry?.baseline ?? [], this.#exports.wl_base_attach);
			this.#exports.wl_free(namePtr);
		}
	}

	#restore(snapshot: Uint8Array): void {
		const view = new DataView(snapshot.buffer, snapshot.byteOffset, snapshot.byteLength);
		const word = (index: number) => view.getUint32(index * 4, true);
		if (word(0) !== SNAPSHOT_MAGIC) {
			throw new Error('Not a workers-lua snapshot');
		}
		const pages = word(1);
		const jsonLength = word(4);
		const rangeCount = word(5);
		// another lua.wasm (another workers-lua version, or the variant with the compiler) lays out memory differently
		if (word(3) !== this.#wasm.wl_build_id() >>> 0) {
			throw new SnapshotMismatchError('it was recorded with a different lua.wasm');
		}
		if (word(6) !== this.#wasm.__indirect_function_table.length) {
			throw new SnapshotMismatchError('it was recorded with different compiled functions (kernels.wasm)');
		}
		const { memory } = this.#wasm;
		memory.grow(pages - (memory.buffer.byteLength / 65536));
		const bytes = this.#bytes();
		let offset = (7 + (rangeCount * 2)) * 4;
		this.#replay = JSON.parse(this.#decoder.decode(snapshot.subarray(offset, offset + jsonLength)), decodeNumber) as Event[];
		offset += jsonLength;
		for (let range = 0; range < rangeCount; range++) {
			const start = word(7 + (range * 2));
			const length = word(8 + (range * 2));
			bytes.set(snapshot.subarray(offset, offset + length), start);
			offset += length;
		}
		this.#scratch = word(2);
		this.#exports = this.#replayedExports();
	}

	// Logs the host calls Lua makes while recording, with the memory they read in place of pointers
	#recorded(imports: Imports): Imports {
		const recorded: Imports = {};
		for (const [name, fn] of Object.entries(imports)) {
			recorded[name] = (...args: never[]) => {
				const log = this.#log;
				if (!log) {
					return fn(...args);
				}
				log.push(['import', name, this.#recordedArgs(name, args), this.#toWrite(name)]);
				const result = fn(...args);
				log.push(['result', result ?? null]);
				return result;
			};
		}
		return recorded;
	}

	#recordedArgs(name: string, args: number[]): unknown[] {
		const [ptr = 0, length = 0] = args;
		switch (name) {
			case 'push_string': {
				return [this.#decode(ptr, length)];
			}
			case 'push_bytes':
			case 'push_encoded': {
				return [[...this.#memory(ptr, length)]];
			}
			case 'release': {
				return [[...new Int32Array(this.#exports.memory.buffer, ptr, length)]];
			}
			case 'pop_string':
			case 'take_stash': {
				return [];
			}
			default: {
				return args;
			}
		}
	}

	// What a host call is about to write to memory, which a replay checks it would write the same
	#toWrite(name: string): unknown {
		if (name === 'pop_string') {
			return this.#top();
		}
		if (name === 'take_stash') {
			return [...(this.#top() as Uint8Array)];
		}
		return null;
	}

	#recordedExports(wasm: Exports): Exports {
		return wrapFunctions(wasm, (name, fn) => (...args: unknown[]) => {
			this.#log?.push(['call', name, args]);
			const result = fn(...args);
			this.#log?.push(['return', result ?? null]);
			return result;
		});
	}

	// WASI calls (clocks, randomness, output) depend on when and where they run, so a snapshot can't hold them
	#guardedWasi(wasi: Imports): Imports {
		const guarded: Imports = {};
		for (const [name, fn] of Object.entries(wasi)) {
			guarded[name] = (...args: never[]) => {
				if (this.#log) {
					this.#unreplayable ??= name;
				}
				return fn(...args);
			};
		}
		return guarded;
	}

	#next(): Event {
		const event = this.#replay?.[this.#cursor++];
		if (!event) {
			throw new SnapshotMismatchError('it ran out of recorded events');
		}
		return event;
	}

	// Calls into the VM answered from the log, running the host calls Lua made during them for real
	#replayedExports(): Exports {
		return wrapFunctions(this.#wasm, name => (...args: unknown[]) => this.#replayCall(name, args));
	}

	#replayCall(name: string, args: unknown[]): unknown {
		const call = this.#next();
		if (call[0] !== 'call' || call[1] !== name || !same(call[2], args)) {
			throw new SnapshotMismatchError(`expected ${JSON.stringify(call)}, but the runtime called ${name}`);
		}
		for (;;) {
			const event = this.#next();
			if (event[0] === 'return') {
				return event[1];
			}
			if (event[0] !== 'import') {
				throw new SnapshotMismatchError(`unexpected ${event[0]} during ${name}`);
			}
			const [, importName, importArgs, written] = event;
			const result = this.#replayImport(importName, importArgs, written);
			const recorded = this.#next();
			if (recorded[0] !== 'result' || !same(recorded[1], result)) {
				throw new SnapshotMismatchError(`${importName} returned ${String(result)}, not ${JSON.stringify(recorded[1])}`);
			}
		}
	}

	#replayImport(name: string, args: unknown[], written: unknown): unknown {
		switch (name) {
			case 'push_string': {
				this.#stack.push(args[0]);
				return null;
			}
			case 'push_bytes': {
				this.#stack.push(Uint8Array.from(args[0] as number[]));
				return null;
			}
			case 'push_encoded': {
				const bytes = Uint8Array.from(args[0] as number[]);
				this.#stack.push(this.#reader.read(bytes, 0, bytes.length));
				return null;
			}
			case 'release': {
				this.#release(args[0] as number[]);
				return null;
			}
			case 'pop_string': {
				const value = this.#top();
				if (!same(value, written)) {
					throw new SnapshotMismatchError(`Lua would receive ${String(value)}, not ${String(written)}`);
				}
				if (typeof value !== 'string' || value.length > SCRATCH_CHARS) {
					return -1;
				}
				this.#pop();
				return this.#encoder.encode(value).length;
			}
			case 'take_stash': {
				if (!same([...(this.#pop() as Uint8Array)], written)) {
					throw new SnapshotMismatchError('Lua would receive different bytes');
				}
				return null;
			}
			default: {
				return (this.#hostCalls[name] as (...args: unknown[]) => unknown)(...args);
			}
		}
	}

	// All of memory, viewed again after memory grows, which detaches the old buffer
	// Growing memory detaches the old buffer, which empties its views: checking that is quicker than reading
	// memory.buffer each time
	#bytes(): Uint8Array {
		if (this.#view.byteLength === 0) {
			const { buffer } = this.#exports.memory;
			this.#view = new Uint8Array(buffer);
			this.#numberView = new DataView(buffer);
		}
		return this.#view;
	}

	// A DataView of memory, for writing numbers to the scratch buffer, which needn't be aligned
	#numbers(): DataView {
		this.#bytes();
		return this.#numberView;
	}

	#memory(ptr: number, length: number): Uint8Array {
		return this.#bytes().subarray(ptr, ptr + length);
	}

	#decode(ptr: number, length: number): string {
		return this.#decodeBytes(this.#bytes(), ptr, length);
	}

	#decodeBytes(bytes: Uint8Array, ptr: number, length: number): string {
		if (length <= SHORT_STRING) {
			// one flat string from the codes, where concatenating would make a rope for workerd to flatten again
			const codes = this.#codes;
			codes.length = length;
			let i = 0;
			for (; i < length; i++) {
				const byte = bytes[ptr + i] ?? 0x80;
				if (byte >= 0x80) {
					break;
				}
				codes[i] = byte;
			}
			if (i === length) {
				// eslint-disable-next-line unicorn/prefer-code-point -- these are ASCII bytes, and fromCharCode skips fromCodePoint's range checks
				return String.fromCharCode.apply(null, codes);
			}
		}
		return this.#decoder.decode(bytes.subarray(ptr, ptr + length));
	}

	// Writes a short ASCII string to the scratch buffer, returning its length, or -1 when it isn't ASCII: quicker than
	// encodeInto for the short strings most reads return, which in workerd is a call into its C++
	#writeAscii(value: string, scratch = this.#scratch): number {
		const bytes = this.#bytes();
		for (let i = 0; i < value.length; i++) {
			// eslint-disable-next-line unicorn/prefer-code-point -- non-ASCII units (>= 0x80) fall back to TextEncoder
			const code = value.charCodeAt(i);
			if (code >= 0x80) {
				return -1;
			}
			bytes[scratch + i] = code;
		}
		return value.length;
	}

	#copyIn(bytes: Uint8Array): number {
		const ptr = this.#exports.wl_malloc(Math.max(bytes.length, 1));
		if (ptr === 0) {
			throw new Error('Lua is out of memory');
		}
		// while replaying, memory already holds what the recording wrote, and more since
		if (!this.#replay) {
			this.#memory(ptr, bytes.length).set(bytes);
		}
		return ptr;
	}

	#pop(): unknown {
		return this.#stack.pop();
	}

	// The top count values, in order; most calls take one or two, which popping gets quicker than splice
	#popArgs(count: number): unknown[] {
		if (count === 0) {
			return [];
		}
		const stack = this.#stack;
		if (count === 1) {
			return [stack.pop()];
		}
		if (count === 2) {
			const last = stack.pop();
			return [stack.pop(), last];
		}
		return stack.splice(stack.length - count);
	}

	#top(): unknown {
		return this.#stack.at(-1);
	}

	// The id of a new ref to value, which Lua holds until it releases it
	#newRef(value: unknown): number {
		const id = this.#freeRefs.pop() ?? this.#refs.length;
		this.#refs[id] = value;
		return id;
	}

	#isThenable(value: unknown): boolean {
		if (value instanceof Promise) {
			return true;
		}
		let then: unknown;
		try {
			({ then } = value as { then?: unknown; });
		} catch {
			// a then getter that throws makes no promise Lua could wait on
		}
		this.#throwIfBroken();
		return typeof then === 'function';
	}

	// The kind of value Lua receives a host value as
	#kind(value: unknown): number {
		switch (typeof value) {
			case 'undefined': {
				return JS_NIL;
			}
			case 'boolean': {
				return JS_BOOLEAN;
			}
			case 'number': {
				return JS_NUMBER;
			}
			case 'string': {
				return JS_STRING;
			}
			case 'function': {
				if (this.#luaFunctions.has(value as AnyFunction)) {
					return JS_LUA_FUNCTION;
				}
				// RPC results (JsRpcPromise) and properties are callable thenables
				return this.#isThenable(value) ? JS_THENABLE : JS_FUNCTION;
			}
			case 'object': {
				if (value === null) {
					return JS_NIL;
				}
				return this.#isThenable(value) ? JS_THENABLE : JS_OBJECT;
			}
			default: {
				return JS_OBJECT;
			}
		}
	}

	// Runs an operation that may throw, pushing its result and returning its kind, or pushing what it threw and
	// returning -1, for Lua to raise
	#result(operation: () => unknown): number {
		try {
			const value = operation();
			this.#throwIfBroken();
			return this.#hand(value);
		} catch (error) {
			this.#throwIfBroken();
			this.#stack.push(error);
			return -1;
		}
	}

	// Hands Lua a value, returning its kind: a primitive's data at data (the scratch buffer) and a new ref's id in the
	// kind, saving the call that would pop it, anything else on the stack. Not while recording or replaying a snapshot,
	// whose log checks what each call returns.
	#hand(value: unknown, data = this.#scratch): number {
		if (!this.#log && !this.#replay) {
			switch (typeof value) {
				case 'undefined': {
					return JS_INLINE | JS_NIL;
				}
				case 'boolean': {
					return JS_INLINE | JS_BOOLEAN | (value ? 1 << 8 : 0);
				}
				case 'number': {
					this.#numbers().setFloat64(data, value, true);
					return JS_INLINE | JS_NUMBER;
				}
				case 'string': {
					if (value.length <= SHORT_STRING) {
						const length = this.#writeAscii(value, data);
						if (length >= 0) {
							return JS_INLINE | JS_STRING | (length << 8);
						}
					}
					break;
				}
				case 'object':
				case 'function': {
					if (value === null) {
						return JS_INLINE | JS_NIL;
					}
					const kind = this.#kind(value);
					if (kind === JS_LUA_FUNCTION) {
						return JS_INLINE | kind | ((this.#luaFunctions.get(value as AnyFunction) ?? 0) << 8);
					}
					if ((this.#freeRefs.at(-1) ?? this.#refs.length) < INLINE_LIMIT) {
						return JS_INLINE | kind | (this.#newRef(value) << 8);
					}
					break;
				}
				default: {
					break;
				}
			}
		}
		this.#stack.push(value);
		return this.#kind(value);
	}

	// A crash in a call back into the VM ends the outer call too, whether JavaScript threw it on or caught it: Lua can't
	// go on where it left off, nor take it as an error
	#throwIfBroken(): void {
		if (this.#broken !== undefined) {
			throw this.#broken;
		}
	}

	// Runs an operation that may throw, leaving what it threw on the stack for Lua to raise
	#guard(operation: () => void): number {
		try {
			operation();
			this.#throwIfBroken();
			return 0;
		} catch (error) {
			this.#throwIfBroken();
			this.#stack.push(error);
			return 1;
		}
	}

	#release(ids: Iterable<number>): void {
		for (const id of ids) {
			this.#refs[id] = undefined;
			this.#freeRefs.push(id);
		}
	}

	#wrapLuaFunction(ref: number): AnyFunction {
		const fn = (...args: unknown[]) => this.#call(ref, args);
		this.#luaFunctions.set(fn, ref);
		this.#finalizer.register(fn, ref);
		return fn;
	}

	// Calls a Lua function: its result when it finishes without waiting, otherwise a promise of it
	#call(ref: number, args: unknown[]): unknown {
		const value = this.#resume(-1, args, ref);
		if (this.#waiting) {
			return this.#wait(this.#exports.wl_thread_started(), value);
		}
		return value;
	}

	async #wait(tid: number, promise: unknown): Promise<unknown> {
		// Held by this call alone, which only the promise it waits on keeps: collected, it tells #abandoned the wait is over
		const ticket = {};
		this.#abandoned.register(ticket, tid, ticket);
		try {
			let pending = promise;
			for (;;) {
				let args: unknown[];
				try {
					args = [true, await pending];
				} catch (error) {
					args = [false, error];
				}
				const value = this.#resume(tid, args);
				if (!this.#waiting) {
					return value;
				}
				pending = value;
			}
		} finally {
			this.#abandoned.unregister(ticket);
		}
	}

	// Resumes a thread, returning its first result, or the promise it waits on with #waiting set
	#resume(tid: number, args: unknown[], ref?: number): unknown {
		if (this.#broken !== undefined) {
			throw new Error('This Lua VM crashed while running an earlier call, so it can run nothing more', { cause: this.#broken });
		}
		if (this.#writingArgs) {
			return this.#resumeInside(tid, args, ref);
		}
		const stack = this.#stack;
		const base = stack.length;
		// arguments go in the scratch buffer's slots, as #hand() hands values, except in a recording, which logs them
		const inline = !this.#log && !this.#replay && args.length <= ARG_SLOTS ? 1 : 0;
		if (inline) {
			this.#writingArgs = true;
			for (const [i, arg] of args.entries()) {
				const slot = this.#scratch + (i * ARG_SLOT);
				const kind = this.#hand(arg, slot + 8);
				this.#numbers().setInt32(slot, kind, true);
			}
			this.#writingArgs = false;
		} else {
			for (const arg of args) {
				stack.push(arg);
			}
		}
		let status: number;
		if (ref === undefined) {
			status = this.#exports.wl_thread_resume(tid, args.length, inline);
		} else {
			status = this.#exports.wl_thread_start(ref, args.length, inline);
		}
		this.#waiting = status === THREAD_WAITING;
		// results are the top values, as a conversion that failed and was caught may have left others below them
		let value: unknown;
		let frames = '';
		if (status < 0) {
			value = stack.at(-1);
			if (status === THREAD_FAILED) {
				// a failed thread's frames are below its error
				frames = String(stack.at(-2));
			}
		} else if (status > 0) {
			value = stack[stack.length - status];
		}
		stack.length = base;
		if (status === THREAD_FAILED) {
			throw thrownFrom(value, frames);
		}
		return value;
	}

	// Resumes a thread while another resume writes its arguments, one of which has a then getter that calls Lua: they
	// share the scratch buffer, so what the other wrote is put back
	#resumeInside(tid: number, args: unknown[], ref?: number): unknown {
		const written = new Uint8Array(this.#memory(this.#scratch, SCRATCH_SIZE));
		this.#writingArgs = false;
		try {
			return this.#resume(tid, args, ref);
		} finally {
			this.#writingArgs = true;
			this.#bytes().set(written, this.#scratch);
		}
	}

	#imports(): Imports {
		const stack = this.#stack;
		return {
			push_undefined: () => {
				stack.push(undefined);
			},
			push_null: () => {
				stack.push(null);
			},
			push_boolean: (value: number) => {
				stack.push(value !== 0);
			},
			push_number: (value: number) => {
				stack.push(value);
			},
			push_string: (ptr: number, length: number) => {
				stack.push(this.#decode(ptr, length));
			},
			push_key: (id: number) => {
				stack.push(this.#keys[id]);
			},
			cache_key: () => {
				this.#keys.push(this.#top());
				return this.#keys.length - 1;
			},
			reset_keys: () => {
				this.#keys = [];
			},
			push_encoded: (ptr: number, length: number) => {
				stack.push(this.#reader.read(this.#bytes(), ptr, ptr + length));
			},
			push_bytes: (ptr: number, length: number) => {
				stack.push(new Uint8Array(this.#memory(ptr, length)));
			},
			push_ref: (id: number) => {
				stack.push(this.#refs[id]);
			},
			push_function: (ref: number) => {
				stack.push(this.#wrapLuaFunction(ref));
			},
			push_object: () => {
				stack.push({});
			},
			push_array: () => {
				stack.push([]);
			},
			push_global: () => {
				stack.push(globalThis);
			},
			set_property: () => {
				const value = this.#pop();
				const key = this.#pop();
				setOwn(this.#top() as Record<string, unknown>, String(key), value);
			},
			append: () => {
				const value = this.#pop();
				(this.#top() as unknown[]).push(value);
			},
			height: () => stack.length,
			truncate: (height: number) => {
				stack.length = height;
			},
			top_type: () => this.#kind(this.#top()),
			pop: () => {
				this.#pop();
			},
			pop_boolean: () => (this.#pop() ? 1 : 0),
			pop_number: () => this.#pop() as number,
			pop_ref: () => this.#newRef(this.#pop()),
			pop_function: () => this.#luaFunctions.get(this.#pop() as AnyFunction),
			// The bytes take the value's place on the stack until Lua takes them: Lua allocates in between, which can run
			// __gc metamethods that stash values of their own, and the stack keeps each call's apart.
			stash: () => {
				const value = this.#top();
				let bytes: Uint8Array;
				try {
					if (typeof value === 'string') {
						bytes = this.#encoder.encode(value);
					} else if (value instanceof ArrayBuffer) {
						bytes = new Uint8Array(value);
					} else if (ArrayBuffer.isView(value)) {
						bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
					} else {
						return -1;
					}
				} catch (error) {
					// the buffer is detached, as transferring it leaves it
					this.#throwIfBroken();
					stack[stack.length - 1] = error;
					return -2;
				}
				stack[stack.length - 1] = bytes;
				return bytes.length;
			},
			pop_string: () => {
				const value = this.#top() as string;
				if (value.length > SCRATCH_CHARS) {
					return -1;
				}
				if (value.length <= SHORT_STRING) {
					const ascii = this.#writeAscii(value);
					if (ascii >= 0) {
						this.#pop();
						return ascii;
					}
				}
				const { written } = this.#encoder.encodeInto(value, this.#memory(this.#scratch, SCRATCH_SIZE));
				this.#pop();
				return written;
			},
			open: () => {
				const value = this.#top();
				let entries: [string, unknown][];
				try {
					if (Array.isArray(value)) {
						const items = [...(value as unknown[])];
						this.#pop();
						for (let i = items.length - 1; i >= 0; i--) {
							stack.push(items[i]);
						}
						return (items.length * 2) + 1;
					}
					if (!isPlainObject(value)) {
						return -1;
					}
					entries = Object.entries(value as object);
				} catch {
					// a getter or proxy that throws leaves the value a JsValue
					this.#throwIfBroken();
					return -1;
				}
				this.#throwIfBroken();
				this.#pop();
				for (const [key, item] of entries) {
					stack.push(key, item);
				}
				return entries.length * 2;
			},
			encode_ref: (ref: number, deep: number) => {
				// a recording logs each value Lua is given, which this would hand over unlogged
				if (this.#log || this.#replay) {
					return -1;
				}
				let encoded: Uint8Array | undefined;
				try {
					let value = this.#refs[ref];
					// ipairs reads an iterator's values, as for...of does
					if (deep === 0 && !Array.isArray(value) && isIterable(value)) {
						value = [...value];
					}
					encoded = this.#writer.write(value, deep !== 0);
					this.#throwIfBroken();
				} catch (error) {
					this.#throwIfBroken();
					if (error instanceof TooDeepError) {
						return -2;
					}
					// a getter, proxy or iterator that threw, which Lua raises
					stack.push(error);
					return -3;
				}
				if (!encoded) {
					return -1;
				}
				if (encoded.length <= SCRATCH_SIZE) {
					this.#bytes().set(encoded, this.#scratch);
				} else {
					// a copy on the stack, as Lua may collect garbage, running __gc metamethods that convert values, before it
					// takes it
					stack.push(new Uint8Array(encoded));
				}
				return encoded.length;
			},
			take_encoded: (ptr: number) => {
				this.#bytes().set(this.#pop() as Uint8Array, ptr);
			},
			take_stash: (ptr: number) => {
				const bytes = this.#pop() as Uint8Array;
				this.#memory(ptr, bytes.length).set(bytes);
			},
			get: () => this.#result(() => {
				const key = this.#pop();
				const object = this.#pop() as Record<PropertyKey, unknown>;
				return object[propertyKey(object, key)];
			}),
			get_ref_index: (ref: number, index: number) => this.#result(() => {
				const object = this.#refs[ref] as Record<number, unknown>;
				return object[Array.isArray(object) ? index - 1 : index];
			}),
			get_ref_key: (ref: number, key: number, last: number) => {
				try {
					const value = (this.#refs[ref] as Record<PropertyKey, unknown>)[this.#keys[key] as PropertyKey];
					this.#throwIfBroken();
					if (last !== 0 && value === this.#refs[last]) {
						return JS_SAME;
					}
					return this.#hand(value);
				} catch (error) {
					this.#throwIfBroken();
					stack.push(error);
					return -1;
				}
			},
			set: () => this.#guard(() => {
				const value = this.#pop();
				const key = this.#pop();
				const object = this.#pop() as Record<PropertyKey, unknown>;
				object[propertyKey(object, key)] = value;
			}),
			call: (nargs: number) => this.#result(() => {
				const args = stack.splice(stack.length - nargs);
				const thisArg = this.#pop();
				const fn = this.#pop() as AnyFunction;
				return Reflect.apply(fn, thisArg, args);
			}),
			call_ref: (fn: number, self: number, nargs: number) => this.#result(() => {
				const args = this.#popArgs(nargs);
				return Reflect.apply(this.#refs[fn] as AnyFunction, self < 0 ? undefined : this.#refs[self], args);
			}),
			construct_ref: (ctor: number, nargs: number) => this.#result(() => {
				const args = this.#popArgs(nargs);
				return Reflect.construct(this.#refs[ctor] as new (...args: unknown[]) => unknown, args);
			}),
			instance_of: () => this.#guard(() => {
				const ctor = this.#pop() as AnyFunction;
				const value = this.#pop();
				stack.push(value instanceof ctor);
			}),
			to_string: () => this.#guard(() => {
				stack.push(String(this.#pop()));
			}),
			entries: () => {
				let count = 0;
				try {
					const object = this.#pop() as Record<string, unknown> & { entries?: () => Iterable<[unknown, unknown]>; };
					let pairs: Iterable<[unknown, unknown]>;
					if (Array.isArray(object)) {
						pairs = object.map((value, index) => [index + 1, value]);
					} else if (typeof object.entries === 'function' && Object.getPrototypeOf(object) !== Object.prototype) {
						// Headers, Map, URLSearchParams, FormData and the like
						pairs = object.entries();
					} else if (isIterable(object)) {
						// iterators, as a Map's keys() or a SQL cursor are
						pairs = Array.from(object, (value, index) => [index + 1, value]);
					} else {
						pairs = Object.entries(object);
					}
					for (const [key, value] of pairs) {
						stack.push(key, value);
						count++;
					}
					this.#throwIfBroken();
				} catch (error) {
					this.#throwIfBroken();
					// pairs pushed before the throw are cleared when the call into Lua returns
					stack.push(error);
					return -1;
				}
				return count;
			},
			type_of: () => typeOfIndex(this.#pop()),
			classify: () => {
				const value = this.#pop();
				try {
					if (Array.isArray(value)) {
						return 1;
					}
					return isPlainObject(value) ? 2 : 0;
				} catch {
					// a revoked proxy
					this.#throwIfBroken();
					return 0;
				}
			},
			same_ref: (left: number, right: number) => (this.#refs[left] === this.#refs[right] ? 1 : 0),
			equals: () => {
				const right = this.#pop();
				const left = this.#pop();
				return left === right ? 1 : 0;
			},
			spawn: (nargs: number) => {
				const args = stack.splice(stack.length - nargs);
				const fn = this.#pop() as AnyFunction;
				const promise = Promise.try(fn, ...args);
				this.#throwIfBroken();
				stack.push(promise);
			},
			release: (ptr: number, count: number) => {
				this.#release(new Int32Array(this.#exports.memory.buffer, ptr, count));
			},
		};
	}

	/** Whether a call into the VM crashed (a wasm trap, or the JavaScript stack running out in wasm), which ends it. */
	get broken(): boolean {
		return this.#broken !== undefined;
	}

	/** Starts logging what a snapshot replays: call it after preloading modules, before calling into Lua. */
	record(): void {
		if (!this.#initial) {
			throw new Error('record() needs a VM made with { record: { seed } }');
		}
		this.#log = [];
	}

	/**
	 * The VM's memory, and the log since record(), for a VM in another isolate to start from. That VM replays the same
	 * calls from JavaScript, which rebuilds the JavaScript values Lua holds without running Lua again.
	 */
	snapshot(): Uint8Array {
		const log = this.#log;
		const initial = this.#initial;
		if (!log || !initial) {
			throw new Error('snapshot() needs record() first');
		}
		if (this.#unreplayable) {
			throw new Error(`a snapshot can't replay the call to ${this.#unreplayable}`);
		}
		if (this.#stack.length > 0) {
			throw new Error('a snapshot needs Lua to be idle');
		}
		this.#log = undefined;
		// what freed blocks held would otherwise go into the snapshot; zeroing them changes nothing Lua or the host uses
		this.#wasm.wl_scrub();
		const memory = this.#bytes();
		const header: number[] = [];
		const ranges: Uint8Array[] = [];
		// the C stack below the stack pointer is free between calls
		let i = this.#wasm.__stack_pointer.value;
		while (i < memory.length) {
			if (memory[i] === (initial[i] ?? 0)) {
				i++;
				continue;
			}
			let end = i + 1;
			let gap = 0;
			while (end < memory.length && gap < SNAPSHOT_GAP) {
				if (memory[end] === (initial[end] ?? 0)) {
					gap++;
				} else {
					gap = 0;
				}
				end++;
			}
			end -= gap;
			header.push(i, end - i);
			ranges.push(memory.slice(i, end));
			i = end;
		}
		const json = this.#encoder.encode(JSON.stringify(log, encodeNumber));
		const words = new Uint32Array([SNAPSHOT_MAGIC, memory.length / 65536, this.#scratch, this.#wasm.wl_build_id() >>> 0, json.length, header.length / 2, this.#wasm.__indirect_function_table.length, ...header]);
		const output = new Uint8Array(words.byteLength + json.length + ranges.reduce((sum, range) => sum + range.length, 0));
		output.set(new Uint8Array(words.buffer, words.byteOffset, words.byteLength));
		output.set(json, words.byteLength);
		let offset = words.byteLength + json.length;
		for (const range of ranges) {
			output.set(range, offset);
			offset += range.length;
		}
		return output;
	}

	/** Ends a snapshot's replay, after the same calls that recorded it: Lua runs for real from here. */
	live(): void {
		if (!this.#replay) {
			return;
		}
		if (this.#cursor !== this.#replay.length) {
			throw new SnapshotMismatchError(`${this.#replay.length - this.#cursor} recorded events weren't replayed`);
		}
		this.#replay = undefined;
		this.#exports = this.#checked(this.#wasm);
		for (const ref of this.#unrefs.splice(0)) {
			this.#wasm.wl_unref(ref);
		}
		// math.random isn't for secrets, and Lua seeds it from the clock; crypto's first call costs milliseconds in Node
		this.#exports.wl_reseed(Math.random() * 0x1_00_00_00_00, Math.random() * 0x1_00_00_00_00);
	}

	/** Registers a module for require(): its source, checking its syntax, or bytecode string.dump() made in this VM. */
	preload(name: string, source: string | Uint8Array, chunkName = `=${name}`): void {
		const nameBytes = this.#encoder.encode(name);
		const sourceBytes = typeof source === 'string' ? this.#encoder.encode(source) : source;
		const chunkBytes = this.#encoder.encode(`${chunkName}\0`);
		const namePtr = this.#copyIn(nameBytes);
		const sourcePtr = this.#copyIn(sourceBytes);
		const chunkPtr = this.#copyIn(chunkBytes);
		const base = this.#stack.length;
		const failed = this.#exports.wl_preload(namePtr, nameBytes.length, sourcePtr, sourceBytes.length, chunkPtr, typeof source === 'string' ? 0 : 1);
		this.#exports.wl_free(namePtr);
		this.#exports.wl_free(sourcePtr);
		this.#exports.wl_free(chunkPtr);
		if (failed) {
			const message = String(this.#stack[base]);
			this.#stack.length = base;
			throw new LuaError(message);
		}
		if (typeof source !== 'string') {
			this.#attachKernels(name, nameBytes, source);
		}
	}

	/** How many calls compiled kernels have run, rather than the interpreter. */
	kernelRuns(): number {
		return this.#exports.wl_aot_runs();
	}

	/** How many times compiled functions (src/aot/baseline.ts) were entered, for tests and benchmarks. */
	compiledRuns(): number {
		return this.#exports.wl_base_runs();
	}

	/** A global Lua function, callable from JavaScript. */
	global(name: string): AnyFunction | undefined {
		const ptr = this.#copyIn(this.#encoder.encode(`${name}\0`));
		this.#exports.wl_global(ptr);
		this.#exports.wl_free(ptr);
		return this.#stack.pop() as AnyFunction | undefined;
	}
}
