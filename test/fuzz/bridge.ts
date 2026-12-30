// Random values passed between JavaScript and Lua, compared with what the documentation says each converts to. Reading
// many of them runs code that converts others: getters, proxies and then getters that call Lua, and in Lua __gc and
// __tojs metamethods that call JavaScript, some failing partway through.
import { isDeepStrictEqual } from 'node:util';

import { Random } from './random.js';

import type { LuaVM } from '../../src/runtime/lua-vm.js';

type Lua = (...args: unknown[]) => unknown;

/** The Lua side: a module to preload as "bridge", next to the library's js.lua as "js". */
export const BRIDGE_LUA = `
local js = require('js')
local String, Array = js.global.String, js.global.Array
local bridge = {}
-- the __gc metamethods below fail on purpose
warn('@off')

local function fail()
	pcall(js.tojs, { 1, 'two', { x = { coroutine.create(print) } } })
	pcall(String, {}, { 1, 2 }, 'three', coroutine.create(print))
end

-- what runs in the middle of another conversion
local noises = {
	fail,
	function(value) js.tojs(js.tolua(value)) end,
	function(value) String('a', value, { 1, { b = 2 } }, ('long '):rep(30)) end,
	function() return ('x'):rep(100000):len() end,
	function() collectgarbage('step') end,
	function(value) return Array:of(value, 1, 'x').length end,
	function(value) pcall(error, value) end,
	function(value) coroutine.wrap(function(...) coroutine.yield(...) end)(value, 'x') end,
}
function bridge.noise(kind, value)
	noises[kind % #noises + 1](value)
	return kind
end

local meta = { __gc = function(self)
	String({ self.kind }, { 1, self.kind % 2 == 0 and coroutine.create(print) or 'x' })
end }
local function garbage(kind) setmetatable({ kind = kind }, meta) end

function bridge.stress()
	collectgarbage('incremental')
	collectgarbage('param', 'pause', 0)
	collectgarbage('param', 'stepsize', 0)
	collectgarbage()
end

function bridge.roundtrip(value)
	garbage(1)
	local t = js.tolua(value)
	garbage(2)
	return js.tojs(t)
end

-- the same through tables with metatables, whose lookup of __tojs can collect garbage, and __tojs metamethods
local function wrap(value, kind)
	if type(value) ~= 'table' then return value end
	local copy = setmetatable({}, getmetatable(value) or {})
	for k, v in pairs(value) do copy[k] = wrap(v, kind + 1) end
	garbage(kind)
	if kind % 3 == 0 then
		return setmetatable({}, { __tojs = function() fail() garbage(kind) return copy end })
	end
	return copy
end
function bridge.wrapped(value)
	return js.tojs(wrap(js.tolua(value), 1))
end

function bridge.echo(receive, ...)
	garbage(3)
	return receive(...)
end
function bridge.echoinside(receive, ...)
	return coroutine.wrap(function(...) return select(2, pcall(receive, ...)) end)(...)
end
function bridge.first(value) return value end

-- every way to read an object's properties
function bridge.properties(value, receive)
	for key, item in pairs(value) do
		garbage(4)
		receive(key, item, value[key])
	end
end
function bridge.elements(value, receive)
	receive(#value)
	for i, item in ipairs(value) do receive(i, item, value[i]) end
end

-- waits on each promise in turn, holding values over the wait
function bridge.wait(make, receive, count)
	for i = 1, count do
		local before = ('held %d'):format(i)
		local ok, value = pcall(make, i)
		garbage(i)
		receive(i, before, ok, value)
	end
	return count
end

return bridge
`;

class Instance {
	readonly field = 1;
}

const STRINGS = ['', 'a', 'name', 'length', 'then', '__proto__', 'constructor', '1', '0', 'nil', 'end', 'é', '日本語', '😀', 'a\0b', '\u{FEFF}bom', '\u{D800}', 'x'.repeat(31), 'x'.repeat(32), 'x'.repeat(33), 'é'.repeat(20), 'long '.repeat(80), 'ünïcode '.repeat(150), 'big'.repeat(4000)];
const KEYS = ['a', 'b', 'name', 'constructor', '__proto__', 'then_', '1', '2', '10', '', 'é', '😀', 'a key with spaces', 'k'.repeat(32), 'k'.repeat(33), 'end', 'toString'];
const NUMBERS = [0, -0, 1, -1, 0.5, 1e21, 2 ** 31, -(2 ** 31), 2 ** 32, 2 ** 53, (2 ** 53) + 2, -(2 ** 53), 2 ** 63, -(2 ** 63), 2 ** 64, 5e-324, 1.7976931348623157e308, NaN, Infinity, -Infinity];

function describe(value: unknown): string {
	try {
		return (JSON.stringify(value) ?? String(value)).slice(0, 300);
	} catch {
		return Object.prototype.toString.call(value);
	}
}

// Lua has one nil, and strings of UTF-8, which has no lone surrogates
function primitive(value: unknown): unknown {
	if (value === null) {
		return undefined;
	}
	return typeof value === 'string' ? value.toWellFormed() : value;
}

function isPlain(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	const proto = Object.getPrototypeOf(value) as unknown;
	return proto === Object.prototype || proto === null;
}

/** What a JavaScript value is after js.tolua and js.tojs. */
function converted(value: unknown): unknown {
	if (Array.isArray(value)) {
		const items = value.map(item => converted(item));
		// a table has no nil elements, so an array ends at its last value, and is an object when most of it is holes
		const length = items.findLastIndex(item => item !== undefined) + 1;
		const count = items.filter(item => item !== undefined).length;
		if (length > (2 * count) + 16) {
			return Object.fromEntries(items.map((item, i) => [i + 1, item] as const).filter(([, item]) => item !== undefined));
		}
		return Array.from({ length }, (_, i) => items[i]);
	}
	if (isPlain(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, converted(item)] as const).filter(([, item]) => item !== undefined));
	}
	return primitive(value);
}

/** Runs one seed's conversions through the VM, returning a description of each that went wrong. */
export class BridgeFuzzer {
	readonly #random: Random;
	readonly #lua: Record<string, Lua>;
	readonly #problems: string[] = [];
	#depth = 0;
	// how many more times this step's values call Lua, which under a stressed collector is slow
	#noises = 0;

	// stressed collects garbage whenever Lua allocates, which takes smaller values to be quick
	constructor(vm: LuaVM, seed: number, private readonly stressed: boolean) {
		this.#random = new Random(seed);
		const require = vm.global('require') as Lua;
		// a table converts to an object whose values are its functions
		this.#lua = require('bridge') as Record<string, Lua>;
		if (stressed) {
			this.#lua.stress?.();
		}
	}

	// Calls Lua, as a getter does while the value that holds it converts
	#noise(): void {
		if (this.#depth > 2 || this.#noises <= 0) {
			return;
		}
		this.#noises--;
		this.#depth++;
		try {
			const kind = this.#random.int(0, 1000);
			const result = this.#lua.noise?.(kind, this.#random.chance(0.5) ? { a: [1, 2, { b: 'x' }] } : this.#leaf());
			if (result !== kind) {
				this.#problems.push(`noise(${kind}) returned ${String(result)}`);
			}
		} finally {
			this.#depth--;
		}
	}

	#primitive(): unknown {
		const random = this.#random;
		return random.pick([
			() => random.pick(STRINGS),
			() => random.pick(NUMBERS),
			() => random.int(-1000, 1000),
			() => random.next() * 1e6,
			() => random.chance(0.5),
			() => (random.chance(0.5) ? null : undefined),
		])();
	}

	// A value Lua holds as a JsValue, and hands back as the same object
	#opaque(): unknown {
		const noise = () => {
			this.#noise();
		};
		return this.#random.pick([
			() => new Map([['k', 'v']]),
			() => new Instance(),
			() => new Date(0),
			() => Symbol('s'),
			() => 12n,
			() => () => 1,
			() => new Uint8Array(3),
			// asked whether it's a promise
			// eslint-disable-next-line unicorn/no-thenable -- on purpose, as Lua reads it
			() => Object.create({ get then() {
				noise();
				return undefined;
			} }) as unknown,
			() => new Proxy(new Instance(), {
				get(target, key) {
					noise();
					return Reflect.get(target, key) as unknown;
				},
				getPrototypeOf(target) {
					noise();
					return Reflect.getPrototypeOf(target);
				},
			}),
		])();
	}

	#leaf(): unknown {
		return this.#random.chance(0.8) ? this.#primitive() : this.#opaque();
	}

	#value(depth: number): unknown {
		const random = this.#random;
		if (depth <= 0 || random.chance(0.4)) {
			return this.#leaf();
		}
		if (random.chance(0.5)) {
			const length = random.chance(this.stressed ? 0 : 0.05) ? 300 : random.int(0, 7);
			const array = Array.from({ length }, () => this.#value(depth - 1));
			return random.chance(0.1) ? new Proxy(array, {
				get: (target, key) => {
					this.#noise();
					return Reflect.get(target, key) as unknown;
				},
			}) : array;
		}
		return this.#object(depth);
	}

	#object(depth: number): object {
		const random = this.#random;
		const object = (random.chance(0.1) ? Object.create(null) : {}) as Record<string, unknown>;
		for (let i = random.chance(this.stressed ? 0 : 0.05) ? 100 : random.int(0, 6); i > 0; i--) {
			const key = random.chance(0.7) ? random.pick(KEYS) : `key${random.int(0, 200)}`;
			const value = this.#value(depth - 1);
			if (random.chance(0.15)) {
				Object.defineProperty(object, key, { enumerable: true, configurable: true, get: () => {
					this.#noise();
					return value;
				} });
			} else {
				Object.defineProperty(object, key, { enumerable: true, configurable: true, writable: true, value });
			}
		}
		return object;
	}

	#expect(what: string, actual: unknown, expected: unknown): void {
		if (!isDeepStrictEqual(actual, expected)) {
			this.#problems.push(`${what}: got ${describe(actual)}, not ${describe(expected)}`);
		}
	}

	// Values passed as they are: primitives as Lua holds them, anything else the same object
	#same(what: string, actual: unknown[], expected: unknown[]): void {
		const same = actual.length === expected.length && expected.every((value, i) => Object.is(primitive(value), actual[i]));
		if (!same) {
			this.#problems.push(`${what}: got ${describe(actual)}, not ${describe(expected)}`);
		}
	}

	// One of several calls in flight, each waiting on promises of its own
	async #wait(): Promise<void> {
		const random = this.#random;
		const count = random.int(1, 5);
		const outcomes = Array.from({ length: count }, () => {
			return { ok: random.chance(0.7), value: this.#leaf(), now: random.chance(0.2) };
		});
		const received: unknown[][] = [];
		const result = await this.#lua.wait?.(async (i: number) => {
			const { ok, value, now } = outcomes[i - 1] ?? { ok: false, value: 'no outcome', now: true };
			if (!now) {
				await Promise.resolve();
			}
			if (ok) {
				return value;
			}
			throw value;
		}, (...values: unknown[]) => {
			received.push(values);
		}, count);
		this.#same('waits', [result], [count]);
		for (const [i, { ok, value }] of outcomes.entries()) {
			// what Lua raises in place of a nil error
			this.#same(`wait ${i + 1}`, received[i] ?? [], [i + 1, `held ${i + 1}`, ok, ok ? value : value ?? '<no error object>']);
		}
	}

	async run(steps: number): Promise<string[]> {
		const random = this.#random;
		const lua = this.#lua;
		for (let step = 0; step < steps; step++) {
			this.#noises = 20;
			await random.pick([
				() => {
					const value = random.chance(0.5) ? this.#object(this.stressed ? 2 : 4) : this.#value(this.stressed ? 2 : 4);
					this.#expect('roundtrip', lua.roundtrip?.(value), converted(value));
				},
				() => {
					const value = random.chance(0.5) ? this.#object(this.stressed ? 2 : 3) : this.#value(this.stressed ? 2 : 3);
					this.#expect('wrapped', lua.wrapped?.(value), converted(value));
				},
				() => {
					const count = random.pick([0, 1, 2, 3, 5, 8, 25, 26, 60]);
					const args = Array.from({ length: count }, () => (random.chance(0.2) ? this.#value(2) : this.#leaf()));
					let received: unknown[] = [];
					const answer = this.#leaf();
					const echo = random.chance(0.5) ? lua.echo : lua.echoinside;
					const result = echo?.((...given: unknown[]) => {
						received = given;
						this.#noise();
						return answer;
					}, ...args);
					this.#same(`${count} arguments`, received, args);
					this.#same('result', [result], [answer]);
				},
				() => {
					const object = this.#object(2) as Record<string, unknown>;
					const received = new Map<unknown, unknown[]>();
					lua.properties?.(object, (key: unknown, ...values: unknown[]) => {
						received.set(key, values);
					});
					for (const [key, value] of Object.entries(object)) {
						// Lua's name for then, which it can't write as a method's name
						const read = key === 'then_' ? (object as { then?: unknown; }).then : value;
						this.#same(`property ${key}`, received.get(key) ?? [], [value, read]);
					}
				},
				() => {
					const array = Array.from({ length: random.int(0, 12) }, () => this.#value(1));
					const received: unknown[][] = [];
					lua.elements?.(array, (...values: unknown[]) => {
						received.push(values);
					});
					this.#same('length', received[0] ?? [], [array.length]);
					for (const [i, item] of array.entries()) {
						this.#same(`element ${i}`, received[i + 1] ?? [], [i + 1, item, item]);
					}
				},
				async () => {
					await Promise.all(Array.from({ length: random.int(1, 6) }, async () => this.#wait()));
				},
			])();
		}
		return this.#problems;
	}
}
