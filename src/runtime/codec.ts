// Values encoded to cross between Lua and JavaScript in one call, rather than one for each key and value: a tag byte
// per value, then a double, a u32 length and bytes, a u32 count of values or key-value pairs, or a u32 id. Must match
// encode() and decode() in csrc/bridge.c.

export const TAG_UNDEFINED = 0;
export const TAG_FALSE = 1;
export const TAG_TRUE = 2;
export const TAG_NUMBER = 3;
export const TAG_STRING = 4;
export const TAG_ARRAY = 5;
export const TAG_OBJECT = 6;
// a JsValue's ref id
export const TAG_REF = 7;
// a Lua function's registry index
export const TAG_FUNCTION = 8;

// how deeply nested a value can be, as MAX_DEPTH in csrc/bridge.c
const MAX_DEPTH = 100;

export interface CodecHost {
	string: (bytes: Uint8Array, start: number, length: number) => string;
	ref: (id: number) => unknown;
	luaFunction: (registry: number) => unknown;
	// the ref id of a value Lua will hold, and the registry index of a Lua function, if value is one
	newRef: (value: unknown) => number;
	luaFunctionOf: (value: unknown) => number | undefined;
	release: (ids: number[]) => void;
}

/** Sets a property of an object made from a table, where a __proto__ key is data rather than the object's prototype. */
export function setOwn(object: Record<string, unknown>, key: string, value: unknown): void {
	if (key === '__proto__') {
		Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
	} else {
		object[key] = value;
	}
}

// Whether value converts to a table: an array, or when deep a plain object, as tolua() in csrc/bridge.c converts
function isTable(value: unknown, deep: boolean): boolean {
	if (Array.isArray(value)) {
		return true;
	}
	if (!deep || typeof value !== 'object' || value === null) {
		return false;
	}
	const proto = Object.getPrototypeOf(value) as unknown;
	return proto === Object.prototype || proto === null;
}

// The most bytes a key the reader remembers has, and how many it remembers (a power of two)
const CACHED_KEY = 32;
const KEY_CACHE = 256;

// Reads a value Lua encoded
export class Reader {
	// recent keys by a hash of their bytes: rows of a table share theirs, and a new string for each costs more to make
	// and to look up in the object
	readonly #keys: string[] = Array.from({ length: KEY_CACHE }, () => '');
	#bytes: Uint8Array = new Uint8Array(0);
	#view: DataView = new DataView(new ArrayBuffer(0));
	#at = 0;

	constructor(private readonly host: CodecHost) {}

	#u32(): number {
		const value = this.#view.getUint32(this.#at, true);
		this.#at += 4;
		return value;
	}

	#key(): string {
		const bytes = this.#bytes;
		if (bytes[this.#at] !== TAG_STRING) {
			return String(this.#value());
		}
		this.#at++;
		const length = this.#u32();
		const start = this.#at;
		this.#at += length;
		if (length === 0 || length > CACHED_KEY) {
			return this.host.string(bytes, start, length);
		}
		let hash = length;
		for (let i = 0; i < length; i++) {
			hash = Math.imul(hash, 31) + (bytes[start + i] ?? 0);
		}
		const slot = (hash ^ (hash >>> 8)) & (KEY_CACHE - 1);
		const cached = this.#keys[slot] ?? '';
		// only ASCII keys can match, as other characters' codes aren't their bytes
		let same = cached.length === length;
		for (let i = 0; same && i < length; i++) {
			// eslint-disable-next-line unicorn/prefer-code-point -- compared with bytes
			same = cached.charCodeAt(i) === bytes[start + i];
		}
		if (same) {
			return cached;
		}
		const key = this.host.string(bytes, start, length);
		this.#keys[slot] = key;
		return key;
	}

	#value(): unknown {
		const tag = this.#bytes[this.#at++];
		switch (tag) {
			case TAG_UNDEFINED: {
				return undefined;
			}
			case TAG_FALSE: {
				return false;
			}
			case TAG_TRUE: {
				return true;
			}
			case TAG_NUMBER: {
				const value = this.#view.getFloat64(this.#at, true);
				this.#at += 8;
				return value;
			}
			case TAG_STRING: {
				const length = this.#u32();
				this.#at += length;
				return this.host.string(this.#bytes, this.#at - length, length);
			}
			case TAG_ARRAY: {
				const count = this.#u32();
				const array: unknown[] = [];
				array.length = count;
				for (let i = 0; i < count; i++) {
					array[i] = this.#value();
				}
				return array;
			}
			case TAG_OBJECT: {
				const count = this.#u32();
				const object: Record<string, unknown> = {};
				for (let i = 0; i < count; i++) {
					const key = this.#key();
					setOwn(object, key, this.#value());
				}
				return object;
			}
			case TAG_REF: {
				return this.host.ref(this.#u32());
			}
			case TAG_FUNCTION: {
				return this.host.luaFunction(this.#u32());
			}
			default: {
				throw new Error(`Unknown tag ${String(tag)} in a value from Lua`);
			}
		}
	}

	read(bytes: Uint8Array, start: number, end: number): unknown {
		if (this.#bytes !== bytes) {
			this.#bytes = bytes;
			this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		}
		this.#at = start;
		const value = this.#value();
		if (this.#at === end) {
			return value;
		}
		throw new Error('A value from Lua was encoded with a different length than it was given');
	}
}

export class TooDeepError extends Error {}

// Encodes JavaScript values for Lua: arrays and, when deep, plain objects become tables, anything else a JsValue.
// Reading a value can run a getter that calls Lua, which encodes another: it goes after what is written so far.
export class Writer {
	#bytes = new Uint8Array(256);
	#view = new DataView(this.#bytes.buffer);
	#at = 0;
	// the refs the encodings under way made, released if they fail
	readonly #refs: number[] = [];
	readonly #encoder = new TextEncoder();

	constructor(private readonly host: CodecHost) {}

	#reserve(length: number): void {
		if (this.#at + length > this.#bytes.length) {
			let size = this.#bytes.length * 2;
			while (this.#at + length > size) {
				size *= 2;
			}
			const bytes = new Uint8Array(size);
			bytes.set(this.#bytes.subarray(0, this.#at));
			this.#bytes = bytes;
			this.#view = new DataView(bytes.buffer);
		}
	}

	#tag(tag: number, u32?: number): void {
		this.#reserve(5);
		this.#bytes[this.#at++] = tag;
		if (u32 !== undefined) {
			this.#view.setUint32(this.#at, u32, true);
			this.#at += 4;
		}
	}

	#string(value: string): void {
		// at most three bytes for each UTF-16 unit, after the tag and the length
		this.#reserve(5 + (value.length * 3));
		const start = this.#at + 5;
		let length = 0;
		for (; length < value.length; length++) {
			// eslint-disable-next-line unicorn/prefer-code-point -- non-ASCII units (>= 0x80) fall through to TextEncoder
			const code = value.charCodeAt(length);
			if (code >= 0x80) {
				break;
			}
			this.#bytes[start + length] = code;
		}
		if (length < value.length) {
			length = this.#encoder.encodeInto(value, this.#bytes.subarray(start)).written;
		}
		this.#tag(TAG_STRING, length);
		this.#at += length;
	}

	// Writes value, returning false when it is nested too deeply
	#value(value: unknown, deep: boolean, depth: number): boolean {
		switch (typeof value) {
			case 'undefined': {
				this.#tag(TAG_UNDEFINED);
				return true;
			}
			case 'boolean': {
				this.#tag(value ? TAG_TRUE : TAG_FALSE);
				return true;
			}
			case 'number': {
				this.#reserve(9);
				this.#bytes[this.#at] = TAG_NUMBER;
				this.#view.setFloat64(this.#at + 1, value, true);
				this.#at += 9;
				return true;
			}
			case 'string': {
				this.#string(value);
				return true;
			}
			default: {
				break;
			}
		}
		if (value === null) {
			this.#tag(TAG_UNDEFINED);
			return true;
		}
		if ((depth === 0 || deep) && isTable(value, deep)) {
			if (depth >= MAX_DEPTH) {
				return false;
			}
			if (Array.isArray(value)) {
				// as many as it says, even when a getter changes the array, or a proxy gives a length that isn't one
				const length = value.length >>> 0;
				this.#tag(TAG_ARRAY, length);
				for (let i = 0; i < length; i++) {
					if (!this.#value(value[i], deep, depth + 1)) {
						return false;
					}
				}
				return true;
			}
			const object = value as Record<string, unknown>;
			const keys = Object.keys(object);
			this.#tag(TAG_OBJECT, keys.length);
			for (const key of keys) {
				this.#string(key);
				if (!this.#value(object[key], deep, depth + 1)) {
					return false;
				}
			}
			return true;
		}
		const registry = this.host.luaFunctionOf(value);
		if (registry === undefined) {
			const id = this.host.newRef(value);
			this.#refs.push(id);
			this.#tag(TAG_REF, id);
		} else {
			this.#tag(TAG_FUNCTION, registry);
		}
		return true;
	}

	// The encoding of value, until the next write, or undefined when it isn't an array or, when deep, a plain object;
	// throws a TooDeepError when it is nested too deeply (or recursive) to convert
	write(value: unknown, deep: boolean): Uint8Array | undefined {
		if (!isTable(value, deep)) {
			return undefined;
		}
		const start = this.#at;
		const refs = this.#refs.length;
		try {
			if (!this.#value(value, deep, 0)) {
				throw new TooDeepError();
			}
			this.#refs.length = refs;
			return this.#bytes.subarray(start, this.#at);
		} catch (error) {
			this.host.release(this.#refs.splice(refs));
			throw error;
		} finally {
			this.#at = start;
		}
	}
}
