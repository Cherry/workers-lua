import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import {
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { luaWorker, run } from './helpers.js';

const js = 'local js = require(\'js\'); local g = js.global';

async function fetchText(worker: ReturnType<typeof luaWorker>, env: object = {}): Promise<string> {
	const response = await worker.handlers.fetch(new Request('http://localhost/'), env, {});
	return response.text();
}

describe('failures stay in their request', () => {
	it('raises running out of memory as an error, and goes on answering', async () => {
		const worker = luaWorker(`return { fetch = function()
			local ok, err = pcall(string.rep, 'x', 2^31 - 64)
			return tostring(ok) .. ' ' .. err
		end }`);
		expect(await fetchText(worker)).toBe('false not enough memory');
		expect(await fetchText(worker)).toBe('false not enough memory');
	});

	it('raises a stack overflow as an error', async () => {
		expect(await run(`local function f(n) return 1 + f(n + 1) end
			local ok, err = pcall(f, 1)
			return tostring(ok) .. ' ' .. tostring(err:find('stack overflow') ~= nil)`)).toBe('false true');
	});

	it('names an error by its __tostring, or its type when that fails', async () => {
		const custom = luaWorker('error(setmetatable({}, { __tostring = function() return \'custom error\' end }))');
		await expect(custom.handlers.fetch(new Request('http://localhost/'), {}, {})).rejects.toThrow('custom error');
		const failing = luaWorker('error(setmetatable({}, { __tostring = function() error(\'inner\') end }))');
		await expect(failing.handlers.fetch(new Request('http://localhost/'), {}, {})).rejects.toThrow('(error object is a table value)');
	});

	it('limits calls nested between Lua and JavaScript, rather than running out of stack', async () => {
		const nested = (depth: number) => `${js}
			local f
			f = function(n) if n == 0 then return 0 end return g.Array:of(n):map(function(x) return f(x - 1) + 1 end)[1] end
			local ok, result = pcall(f, ${depth})
			return tostring(ok) .. ' ' .. tostring(result)`;
		expect(await run(nested(50))).toBe('true 50');
		expect(await run(nested(500))).toMatch(/^false .*calls between Lua and JavaScript nested too deeply/);
	});

	it('ends a call that JavaScript crashed the VM in, even if it caught the crash, and answers the next in a new VM', async () => {
		// calls Lua with less and less of the stack left, until it runs out inside the VM
		const deep = (callback: () => unknown): unknown => {
			try {
				return deep(callback);
			} catch {
				return callback();
			}
		};
		const crash = (callback: () => unknown) => {
			try {
				deep(callback);
			} catch {
				// as code that ignores errors would
			}
			return 'went on';
		};
		const worker = luaWorker(`${js}
			local requests = 0
			local function nest(n) return n == 0 and '' or (string.gsub('x', 'x', function() return nest(n - 1) end)) end
			return { fetch = function(request, env)
				requests = requests + 1
				if env.slow then return env.slow() end
				if env.crash then return env.crash(function() return nest(100) end) end
				return 'request ' .. requests
			end }`);
		expect(await fetchText(worker)).toBe('request 1');
		const { promise, resolve } = Promise.withResolvers<string>();
		const waiting = fetchText(worker, { slow: () => promise });
		await expect(fetchText(worker, { crash })).rejects.toThrow();
		resolve('late');
		await expect(waiting).rejects.toThrow('This Lua VM crashed');
		expect(await fetchText(worker)).toBe('request 1');
	});

	it('raises what a getter, proxy or iterator throws while Lua reads a value', async () => {
		const throwing = new Proxy({}, {
			ownKeys() {
				throw new Error('no keys');
			},
		});
		function *broken(): Generator<number> {
			yield 1;
			throw new Error('iterator broke');
		}
		const worker = luaWorker(`${js}
			return { fetch = function(request, env)
				local results = {}
				for _, read in ipairs({
					function() return js.tolua(env.proxy) end,
					function() for _ in ipairs(env.iterator) do end end,
					function() for _ in pairs(env.revoked) do end end,
				}) do
					local ok, err = pcall(read)
					results[#results + 1] = tostring(ok) .. ' ' .. (js.isvalue(err) and err.message or tostring(err))
				end
				return table.concat(results, '|')
			end }`);
		const { proxy: revoked, revoke } = Proxy.revocable({}, {});
		revoke();
		const text = await fetchText(worker, { proxy: throwing, iterator: broken(), revoked });
		const lines = text.split('|');
		expect(lines[0]).toBe('false no keys');
		expect(lines[1]).toBe('false iterator broke');
		expect(lines[2]).toMatch(/^false .*revoked/);
	});
});

describe('Lua\'s own library', () => {
	it('returns no more from coroutine.resume and wrap than the coroutine gave', async () => {
		expect(await run(`local co = coroutine.create(function() coroutine.yield() end)
			local yielded = select('#', coroutine.resume(co))
			local returned = select('#', coroutine.resume(co))
			return yielded .. ' ' .. returned .. ' ' .. select('#', coroutine.wrap(function() end)())`)).toBe('1 1 0');
	});

	it('takes a string position past 2^32 as past the end, but one just past it as valid', async () => {
		expect(await run(`local far = (1 << 32) + 1
			local results = table.pack(
				('abc'):sub(1 << 53) == '',
				select('#', ('abc'):byte(far)) == 0,
				('abc'):find('a', far) == nil,
				('abc'):gmatch('a', far)() == nil,
				not pcall(string.unpack, 'b', 'abc', far),
				('abc'):find('', 4) == 4,
				string.unpack('c0', 'abc', 4) == ''
			)
			for i = 1, results.n do results[i] = tostring(results[i]) end
			return table.concat(results, ' ')`)).toBe('true true true true true true true');
	});
});

describe('calling JavaScript methods', () => {
	it('passes the object as this whether it was read once or again', async () => {
		expect(await run(`${js}
			local ok, json = pcall(g.JSON.stringify, g.JSON, { a = 1 })
			local reread = g.JSON.stringify(g.JSON, { b = 2 })
			local method = g.JSON:stringify({ c = 3 })
			return tostring(ok) .. ' ' .. json .. ' ' .. reread .. ' ' .. method`)).toBe('true {"a":1} {"b":2} {"c":3}');
	});

	it('passes an object to its own method with js.call', async () => {
		expect(await run(`${js}
			local O = g.Object
			return g.JSON:stringify(js.call(O.keys, O, O))`)).toBe('[]');
	});
});

describe('bytes', () => {
	it('reads the bytes of a Blob with js.frombytes', async () => {
		expect(await run(String.raw`${js}
			local blob = js.new(g.Blob, js.array({ js.tobytes('\0\255ab') }))
			local bytes = js.frombytes(blob)
			return #bytes .. ' ' .. bytes:byte(2) .. ' ' .. bytes:sub(3)`)).toBe('4 255 ab');
	});
});

describe('iterating JavaScript values', () => {
	it('goes over every element of an array holding null, as # counts them', async () => {
		expect(await run(`${js}
			local row = g.JSON.parse('[1, null, 3]')
			local seen = {}
			for i, v in ipairs(row) do seen[#seen + 1] = i .. '=' .. tostring(v) end
			return table.concat(seen, ',') .. ' #' .. #row`)).toBe('1=1,2=nil,3=3 #3');
	});

	it('goes over iterators, as for...of does, with pairs and ipairs', async () => {
		expect(await run(`${js}
			local map = js.new(g.Map)
			map:set('a', 1)
			map:set('b', 2)
			local seen = {}
			for i, key in ipairs(map:keys()) do seen[#seen + 1] = i .. '=' .. key end
			for i, value in pairs(map:values()) do seen[#seen + 1] = i .. '=' .. value end
			return table.concat(seen, ',')`)).toBe('1=a,2=b,1=1,2=2');
	});
});

describe('tables as JavaScript objects', () => {
	it('keeps a __proto__ key as data, not the object\'s prototype', async () => {
		expect(await run(`${js}
			local small = js.tojs({ __proto__ = { polluted = true } })
			local big = { __proto__ = { polluted = true } }
			for i = 1, 100 do big['k' .. i] = i end
			big = js.tojs(big)
			return tostring(small.polluted) .. ' ' .. tostring(big.polluted) .. ' ' .. g.JSON:stringify(small)`)).toBe('nil nil {"__proto__":{"polluted":true}}');
	});
});

describe('cleaning up after a call', () => {
	it('closes a handler\'s <close> variables when an error ends it, and when it yields outside a coroutine', async () => {
		const closed: string[] = [];
		const worker = luaWorker(`return { fetch = function(request, env)
				local fail = request.headers:get('fail')
				local held <close> = setmetatable({}, { __close = function() env.closed(fail) end })
				if fail == 'yield' then
					coroutine.yield()
				end
				error('failed')
			end }`);
		const env = {
			closed: (name: string) => {
				closed.push(name);
			},
		};
		for (const fail of ['error', 'yield']) {
			const request = new Request('http://localhost/', { headers: { fail } });
			await expect(worker.handlers.fetch(request, env, {})).rejects.toThrow();
		}
		expect(closed).toEqual(['error', 'yield']);
	});
});

describe('a call whose wait can never finish', () => {
	setFlagsFromString('--expose-gc');
	const collect: () => void = runInNewContext('gc');

	const worker = luaWorker(`local worker = require('worker')
		return { fetch = function(request, env)
			local how = request.headers:get('wait')
			if how == 'collect' then
				collectgarbage()
				return 'collected'
			end
			local guard <close> = setmetatable({}, { __close = function() env.closed(how) end })
			if how == 'sleep' then
				worker.sleep(60000)
			else
				return 'got ' .. env[how]()
			end
		end }`);

	function fetch(wait: string, env: object): Promise<Response> {
		return worker.handlers.fetch(new Request('http://localhost/', { headers: { wait } }), env, {});
	}

	// Lua's collector lets go of the JavaScript values its garbage held, then JavaScript's finds what that leaves
	async function collectGarbage(): Promise<void> {
		for (let i = 0; i < 5; i++) {
			await fetch('collect', {});
			collect();
			await new Promise((resolve) => {
				setImmediate(resolve);
			});
		}
	}

	it('ends the call and closes its variables once nothing can settle the promise, as after a cancelled request', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const closed: string[] = [];
			const env = {
				closed: (how: string) => {
					closed.push(how);
				},
				never: () => new Promise(() => {}),
			};
			fetch('never', env).catch(() => {});
			fetch('sleep', env).catch(() => {});
			await collectGarbage();
			// the timer can still end the sleep
			expect(closed).toEqual(['never']);
			vi.clearAllTimers();
			await collectGarbage();
			expect(closed).toEqual(['never', 'sleep']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('goes on waiting for a promise that something can still settle', async () => {
		const closed: string[] = [];
		const later = Promise.withResolvers<string>();
		const env = {
			closed: (how: string) => {
				closed.push(how);
			},
			later: () => later.promise,
		};
		const response = fetch('later', env);
		await collectGarbage();
		expect(closed).toEqual([]);
		later.resolve('there');
		const answered = await response;
		expect(await answered.text()).toBe('got there');
		expect(closed).toEqual(['later']);
	});
});

describe('garbage collected during a call into JavaScript', () => {
	// A collector that takes a step at every allocation runs __gc metamethods inside the ones the bridge makes mid-conversion
	const churn = `${js}
		collectgarbage('incremental')
		collectgarbage('param', 'pause', 0)
		collectgarbage('param', 'stepsize', 0)
		local function litter(use)
			for _ = 1, 4 do
				setmetatable({}, { __gc = use })
			end
		end`;

	it('gives Lua the long string or bytes it asked for, not one a __gc metamethod read meanwhile', async () => {
		const worker = luaWorker(`${churn}
			return { fetch = function(request, env)
				local wrong = 0
				for i = 1, 300 do
					litter(function() return #env.other, #js.frombytes(env.otherBytes) end)
					if env.text ~= env.expected or js.frombytes(env.bytes) ~= env.expected then
						wrong = wrong + 1
					end
				end
				return tostring(wrong)
			end }`);
		const expected = 'e'.repeat(5000);
		const env = { expected, text: expected, bytes: new TextEncoder().encode(expected), other: 'o'.repeat(7000), otherBytes: new Uint8Array(9000) };
		expect(await fetchText(worker, env)).toBe('0');
	});

	it('converts a large array to the table it asked for, not one a __gc metamethod converted meanwhile', async () => {
		const worker = luaWorker(`${churn}
			return { fetch = function(request, env)
				local wrong = 0
				for i = 1, 300 do
					litter(function() return js.tolua(env.other) end)
					local list = js.tolua(env.list)
					if #list ~= 400 or list[1] ~= 'item 1' or list[400] ~= 'item 400' then
						wrong = wrong + 1
					end
				end
				return tostring(wrong)
			end }`);
		const env = { list: Array.from({ length: 400 }, (_, i) => `item ${i + 1}`), other: Array.from({ length: 900 }, () => 'other') };
		expect(await fetchText(worker, env)).toBe('0');
	});
});

describe('Durable Object identity', () => {
	class Base {
		constructor(readonly ctx: unknown, readonly env: unknown) {}
	}

	function state(name: string): object {
		return { name, blockConcurrencyWhile: async (callback: () => Promise<unknown>) => callback() };
	}

	it('keeps distinct ids when constructors overlap', async () => {
		const worker = luaWorker(`local Counter = require('worker').DurableObject()
			function Counter.new(ctx)
				ctx:pause()
				return setmetatable({ name = ctx.name }, Counter)
			end
			function Counter:get() return self.name end
			return { Counter = Counter }`);
		interface Counter {
			get(): Promise<string>;
		}
		const Counter = worker.durableObject('Counter', Base as never, ['get']) as unknown as new (ctx: unknown, env: unknown) => Counter;
		const make = (name: string) => new Counter({ ...state(name), pause: () => Promise.resolve() }, {});
		const first = make('first');
		const second = make('second');
		expect(await Promise.all([first.get(), second.get()])).toEqual(['first', 'second']);
	});

	it('makes each Durable Object\'s Lua instance again in the VM that replaces it, never reaching another object\'s', async () => {
		const worker = luaWorker(String.raw`local worker = require('worker')
			local Counter = worker.DurableObject()
			function Counter.new(ctx)
				return setmetatable({ name = ctx.name, count = 0 }, Counter)
			end
			function Counter:bump()
				self.count = self.count + 1
				return self.name .. ' ' .. self.count
			end
			function Counter:crash()
				-- straight to the host, where print() would catch what console.log throws
				io.stderr:write('to a console that throws\n')
			end
			return { Counter = Counter }`);
		interface Counter {
			bump(): Promise<string>;
			crash(): Promise<void>;
		}
		const Counter = worker.durableObject('Counter', Base as never, ['bump', 'crash']) as unknown as new (ctx: unknown, env: unknown) => Counter;
		const first = new Counter(state('first'), {});
		const second = new Counter(state('second'), {});
		expect(await first.bump()).toBe('first 1');
		expect(await second.bump()).toBe('second 1');
		expect(await second.bump()).toBe('second 2');

		// an exception thrown through wasm leaves the VM's state unknown, so it runs nothing more
		const log = vi.spyOn(console, 'error').mockImplementation(() => {
			throw new Error('no console');
		});
		await expect(first.crash()).rejects.toThrow('no console');
		log.mockRestore();

		// the new VM numbers its objects from the start, so the third has the id the first had
		const third = new Counter(state('third'), {});
		expect(await third.bump()).toBe('third 1');
		expect(await second.bump()).toBe('second 1');
		expect(await first.bump()).toBe('first 1');
		expect(await third.bump()).toBe('third 2');
	});
});

describe('string hashes', () => {
	it('spread out keys that differ only in bits a weak hash cancels out', async () => {
		// each 8 bytes is one of two blocks, which hashed the same whatever the seed when each word was only multiplied
		const time = async (block: string) => {
			const start = performance.now();
			expect(await run(`
				local t, n = {}, 0
				for i = 0, 8191 do
					local key = {}
					for bit = 0, 12 do key[bit + 1] = (i >> bit) & 1 == 0 and 'aaaabbbb' or '${block}' end
					t[table.concat(key)] = true
				end
				for _ in pairs(t) do n = n + 1 end
				return tostring(n)`)).toBe('8192');
			return performance.now() - start;
		};
		await time('aaacbbbd');
		const ordinary = await time('aaacbbbd');
		expect(await time(String.raw`aaa\xe1bbf\xe2`)).toBeLessThan((ordinary * 5) + 50);
	});
});
