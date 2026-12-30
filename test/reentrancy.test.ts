// Converting a value between Lua and JavaScript can run code that converts others: getters and proxies in JavaScript,
// __tojs, __gc and __close metamethods in Lua. What the outer conversion holds must survive it.
import { describe, expect, it } from 'vitest';

import { luaWorker } from './helpers.js';

type Callback = (...args: unknown[]) => unknown;

async function fetchText(body: string, env: object = {}): Promise<string> {
	const worker = luaWorker(`local js = require('js'); local g = js.global
		return { fetch = function(request, env, ctx)
			${body}
		end }`);
	const response = await worker.handlers.fetch(new Request('http://localhost/'), env, {});
	return response.text();
}

// Conversions that fail partway through, as JavaScript has no coroutines, leaving what they had converted
const FAILS = 'pcall(js.tojs, { 1, 2, { 3, coroutine.create(print) } }) pcall(g.String, {}, {}, coroutine.create(print))';

// Collects garbage whenever Lua allocates: from now, as the last collection makes the settings take effect
const STRESS = `collectgarbage('incremental')
	collectgarbage('param', 'pause', 0)
	collectgarbage('param', 'stepsize', 0)
	collectgarbage()`;

describe('JavaScript that calls Lua while its values are converted', () => {
	// calls callback with an object whose then, which says whether it's a promise, calls Lua
	const call = (callback: Callback, other: Callback) => callback(1, 'two', {
		// eslint-disable-next-line unicorn/no-thenable -- on purpose, as the bridge reads it
		get then() {
			other('x', 'yy', 'zzz', 4);
			return undefined;
		},
	}, 3.5);

	it('gives a Lua function the arguments it was called with', async () => {
		expect(await fetchText(`return env.call(function(a, b, c, d)
			return tostring(a) .. ' ' .. tostring(b) .. ' ' .. js.typeof(c) .. ' ' .. tostring(d)
		end, function() end)`, { call })).toBe('1 two object 3.5');
	});

	it('gives a Lua function its arguments when memory grows meanwhile', async () => {
		expect(await fetchText(`return env.call(function(a, b, c, d)
			return tostring(a) .. ' ' .. tostring(b) .. ' ' .. js.typeof(c) .. ' ' .. tostring(d)
		end, function() return #string.rep('x', 2^23) end)`, { call })).toBe('1 two object 3.5');
	});

	it('converts the whole object when a getter converts another', async () => {
		const inner = { a: [1, 2, 3], b: 'inner'.repeat(100), c: new Map() };
		const outer = (read: Callback) => {
			return {
				before: 'kept',
				list: [new Map([['k', 'v']]), 2],
				get middle() {
					return read(inner);
				},
				after: { x: 1 },
			};
		};
		expect(await fetchText(`local t = js.tolua(env.outer(function(inner) return js.tolua(inner).b:sub(1, 5) end))
			return table.concat({ t.before, t.list[1]:get('k'), t.list[2], t.middle, t.after.x }, ' ')`, { outer })).toBe('kept v 2 inner 1');
	});

	it('converts an array that a getter adds to or empties', async () => {
		const growing: unknown[] = [{
			get value() {
				growing.push('new');
				return 1;
			},
		}, 2];
		const emptied: unknown[] = [{
			get value() {
				emptied.length = 0;
				return 1;
			},
		}, 2, 3];
		expect(await fetchText(`local a, b = js.tolua(env.growing), js.tolua(env.emptied)
			return a[1].value .. ' ' .. a[2] .. ' ' .. b[1].value .. ' ' .. tostring(b[2])`, { growing, emptied })).toBe('1 2 1 nil');
	});
});

describe('Lua that calls JavaScript while its values are converted', () => {
	it('passes a table that a __tojs metamethod takes from', async () => {
		expect(await fetchText(`local t = {}
			local function child()
				return setmetatable({}, { __tojs = function()
					for key in pairs(t) do t[key] = nil end
					return 'child'
				end })
			end
			t.a, t.b, t.c = child(), child(), child()
			return js.tojs({ t, 'end' })[2]`)).toBe('end');
	});

	it('passes a call its arguments when a __tojs metamethod catches a failed conversion', async () => {
		expect(await fetchText(`local value = setmetatable({}, { __tojs = function() ${FAILS} return 'b' end })
			return g.Array:of('a', value, 'c'):join(' ')`)).toBe('a b c');
	});

	it('passes a call its arguments when a __gc metamethod fails to convert its own', async () => {
		expect(await fetchText(`warn('@off')
			local collected, wrong = 0, 0
			local meta = { __gc = function()
				collected = collected + 1
				g.String({}, { 1, coroutine.create(print) })
			end }
			${STRESS}
			for i = 1, 50 do
				local value = setmetatable({}, { __tojs = function()
					local row = setmetatable({ i }, {})
					-- garbage once this returns, which looking for the row's __tojs collects
					setmetatable({}, meta)
					return row
				end })
				if g.JSON:stringify(g.Array:of('a', { value, 2 }, i)) ~= ('["a",[[%d],2],%d]'):format(i, i) then
					wrong = wrong + 1
				end
			end
			return tostring(collected > 0) .. ' ' .. wrong`)).toBe('true 0');
	});

	it('gives a Lua function its arguments when starting it collects garbage', async () => {
		let held: Callback | undefined;
		const hold = (callback: Callback) => {
			held = callback;
		};
		// the first call here needs a coroutine made for it, which is an allocation
		expect(await fetchText(`local call = env.call
			env.hold(function(a, b, c) return tostring(a) .. ' ' .. tostring(b) .. ' ' .. tostring(c) end)
			local meta = { __gc = function() g.String('overwritten') end }
			${STRESS}
			setmetatable({}, meta)
			return call()`, { hold, call: () => held?.(1, 'two', 3.5) })).toBe('1 two 3.5');
	});

	it('runs the whole of a __gc metamethod that calls JavaScript as a waiting call resumes', async () => {
		const later = async () => {
			await Promise.resolve();
			return 'value '.repeat(20);
		};
		// the argument is let go of at the wait, so making the value to resume with is what collects it
		expect(await fetchText(`local started, finished = 0, 0
			local meta = { __tojs = function() return 1 end, __gc = function()
				started = started + 1
				g.String(1)
				finished = finished + 1
			end }
			${STRESS}
			local wrong = 0
			for _ = 1, 50 do
				local ok, value = pcall(env.later, setmetatable({}, meta))
				if not ok or value ~= ('value '):rep(20) then wrong = wrong + 1 end
			end
			return tostring(started > 0) .. ' ' .. started - finished .. ' ' .. wrong`, { later })).toBe('true 0 0');
	});

	it('throws a call\'s own error when a __close metamethod catches a failed conversion', async () => {
		await expect(fetchText(`local c <close> = setmetatable({}, { __close = function() ${FAILS} end })
			error('the real error')`)).rejects.toThrow('the real error');
	});
});

describe('failures while values are converted', () => {
	it('raises reading a detached buffer, rather than crashing', async () => {
		const buffer = new ArrayBuffer(8);
		const view = new Uint8Array(buffer);
		structuredClone(buffer, { transfer: [buffer] });
		expect(await fetchText(`local a, b = pcall(js.frombytes, env.buffer)
			local c, d = pcall(js.frombytes, env.view)
			return tostring(a) .. ' ' .. tostring(b) .. ' ' .. tostring(c) .. ' ' .. tostring(d)`, { buffer, view })).toMatch(/^false .*detached.* false .*detached/i);
	});

	it('lets go of the functions in a table that fails to convert once its request is over', async () => {
		const worker = luaWorker(`local js = require('js')
			local held = setmetatable({}, { __mode = 'k' })
			return { fetch = function()
				collectgarbage()
				collectgarbage()
				local kept = next(held) ~= nil
				local callback = function() end
				held[callback] = true
				local ok = pcall(js.tojs, { callback, { nested = callback }, coroutine.create(print) })
				return tostring(ok) .. ' ' .. tostring(kept)
			end }`);
		for (let i = 0; i < 3; i++) {
			const response = await worker.handlers.fetch(new Request('http://localhost/'), {}, {});
			expect(await response.text()).toBe('false false');
		}
	});

	it('gives the error for calls nested too deeply a stack of its own', async () => {
		let stack: string | undefined;
		const call = (callback: Callback) => {
			try {
				return callback();
			} catch (error) {
				stack ??= (error as Error).stack;
				throw error;
			}
		};
		expect(await fetchText('local function f() return env.call(f) end return tostring(pcall(f))', { call })).toBe('false');
		expect(stack).toMatch(/^LuaError: calls between Lua and JavaScript nested too deeply(?:\n|$)/);
	});

	it('raises deep recursion through both sides as an error', async () => {
		expect(await fetchText(`local function f(n)
				if n % 150 == 0 then return env.call(f, n + 1) end
				return (string.gsub('x', 'x', function() return f(n + 1) end))
			end
			return tostring(pcall(f, 1))`, { call: (callback: Callback, depth: number) => callback(depth) })).toBe('false');
	});
});
