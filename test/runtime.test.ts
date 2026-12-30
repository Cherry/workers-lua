import { describe, expect, it } from 'vitest';

import { LuaError } from '../src/runtime/index.js';
import { luaWorker, rejection, run } from './helpers.js';

const js = 'local js = require(\'js\'); local g = js.global; local worker = require(\'worker\')';

describe('values between Lua and JavaScript', () => {
	it('indexes JavaScript arrays from 1, with # as their length', async () => {
		expect(await run(`${js}
			local arr = g.JSON.parse('[10, 20, 30]')
			local seen = {}
			for i, v in ipairs(arr) do seen[#seen + 1] = i .. '=' .. v end
			return table.concat(seen, ',') .. ' #' .. #arr`)).toBe('1=10,2=20,3=30 #3');
	});

	it('goes over all of a JavaScript array\'s elements with ipairs, holes too, as they were when the loop started', async () => {
		expect(await run(`${js}
			local arr = g.JSON.parse('[1.5, "héllo", true, {"x": 1}, [2], "${'long '.repeat(300)}", null, 9]')
			local seen = {}
			for i, v in ipairs(arr) do
				if i == 1 then arr:push(10) end
				seen[#seen + 1] = js.isvalue(v) and g.JSON.stringify(v) or (type(v) == 'string' and #v > 100 and #v or tostring(v))
			end
			local fns = {}
			for _, fn in ipairs(js.tojs({ function() return 'lua' end })) do fns[#fns + 1] = fn() end
			return table.concat(seen, ',') .. ' #' .. #arr .. ' ' .. fns[1]`)).toBe('1.5,héllo,true,{"x":1},[2],1500,nil,9 #9 lua');
	});

	it('keeps arrays arrays through Lua, when empty or with holes', async () => {
		// key order isn't kept, so compare the parsed value
		expect(JSON.parse(await run(`${js}
			local value = js.tolua(g.JSON.parse('{"empty": [], "holes": [null, 1, null, 2], "nested": [[], {}]}'))
			value.holes[6] = 3
			local marked = js.array({ [2] = 'b' })
			return g.JSON.stringify(js.tojs({ value, marked, js.array({ x = 1 }), { [1] = 'a', [3] = 'c' } }))`)))
			.toEqual([{ empty: [], holes: [null, 1, null, 2, null, 3], nested: [[], {}] }, [null, 'b'], { x: 1 }, { 1: 'a', 3: 'c' }]);
	});

	it('names JavaScript types as typeof does', async () => {
		expect(await run(`${js}
			local names = {}
			for _, v in ipairs({ g.JSON.parse('{}'), g.JSON.parse('[]'), js.new(g.Date, 0), g.Math.max, 'text', 1, true }) do
				names[#names + 1] = js.typeof(v)
			end
			names[#names + 1] = js.typeof(js.null)
			names[#names + 1] = js.typeof(nil)
			return table.concat(names, ',')`)).toBe('object,object,object,function,string,number,boolean,null,undefined');
	});

	it('writes numbers as Lua does, alone and joined to strings', async () => {
		expect(await run(`${js}
			return table.concat({ tostring(0), tostring(-7), tostring(math.mininteger), tostring(math.maxinteger), 'n' .. 12,
				-3 .. 'n', 'f' .. 1.5, 'f' .. -0.0, 2^63 .. '', string.rep('x', 38) .. 123, 'x' .. 1 .. 'y' }, ',')`))
			.toBe(`0,-7,-9223372036854775808,9223372036854775807,n12,-3n,f1.5,f-0.0,9.2233720368547758e+18,${'x'.repeat(38)}123,x1y`);
	});

	it('joins tables as table.concat does, whatever they hold', async () => {
		expect(await run(`${js}
			local long = string.rep('y', 50)
			local proxy = setmetatable({}, { __index = function(_, i) return 'p' .. i end })
			local function fails(...) return (select(2, pcall(table.concat, ...)):match('invalid value') or 'no error') end
			return table.concat({
				table.concat({ 'a', 'b', 'c' }, '-'), table.concat({ 'a', 2, 'c' }), table.concat({ 'a', 'b', 'c' }, '', 2, 3),
				'[' .. table.concat({}, ',') .. ']', '[' .. table.concat({ 'a' }, ',', 3, 2) .. ']', #table.concat({ long, long }, ','),
				table.concat(proxy, ',', 1, 3), fails({ 'a', nil, 'c' }, ',', 1, 3), fails({}, ',', math.mininteger, math.maxinteger),
			}, ' ')`))
			.toBe('a-b-c a2c bc [] [] 101 p1,p2,p3 invalid value invalid value');
		// a loop that allocates only through table.concat still collects what it leaves behind
		expect(await run(`${js}
			local t = { string.rep('z', 1000) }
			for _ = 1, 20000 do table.concat(t, ',', 1, 1) end
			return tostring(collectgarbage('count') < 4096)`)).toBe('true');
	});

	it('keeps Lua\'s pairs and ipairs semantics for tables', async () => {
		expect(await run(`${js}
			local out = {}
			local proxy = setmetatable({}, { __index = function(_, i) if i <= 3 then return i * 10 end end })
			for i, v in ipairs(proxy) do out[#out + 1] = i .. '=' .. v end
			for i in ipairs({ 'a', 'b', nil, 'd' }) do out[#out + 1] = i end
			local seen = {}
			for k, v, extra in pairs({ x = 1, 5 }) do seen[#seen + 1] = tostring(k) .. v .. tostring(extra) end
			table.sort(seen)
			local ok, err = pcall(function() for _ in next, {}, 'missing' do end end)
			return table.concat(out, ',') .. ' ' .. table.concat(seen, ',') .. ' ' .. tostring(ok) .. ' ' .. tostring(err):match('invalid key')`))
			.toBe('1=10,2=20,3=30,1,2 15nil,x1nil false invalid key');
	});

	it('iterates objects, Headers and Maps with pairs', async () => {
		expect(await run(`${js}
			local out = {}
			for k, v in pairs(g.JSON.parse('{"a":1,"b":2}')) do out[#out + 1] = k .. v end
			for k, v in pairs(js.new(g.Headers, { ['x-one'] = '1' })) do out[#out + 1] = k .. v end
			table.sort(out)
			return table.concat(out, ',')`)).toBe('a1,b2,x-one1');
	});

	it('turns whole numbers into integers and others into floats', async () => {
		expect(await run(`${js}
			return math.type(g.Number('3')) .. ' ' .. math.type(g.Number('3.5')) .. ' ' .. math.type(g.Number('1e300'))`)).toBe('integer float float');
	});

	it('converts tables to arrays or objects, with js.array for an empty array and js.null for null', async () => {
		const json = await run(`${js}
			return g.JSON.stringify({ list = { 1, 2 }, empty = js.array(), none = js.null, map = { k = true } })`);
		expect(JSON.parse(json)).toEqual({ list: [1, 2], empty: [], none: null, map: { k: true } });
	});

	it('converts nested tables with their keys, values, functions, JavaScript values and __tojs', async () => {
		const json = await run(`${js}
			local point = setmetatable({}, { __tojs = function() return { x = 1, y = 2 } end })
			local value = {
				holes = { [1] = 'a', [3] = 'c' },
				numbers = { [2.5] = 'half', [10] = 'ten' },
				floats = { 0.1, -0, 1e300 },
				text = 'héllo ✓',
				date = js.new(g.Date, 0),
				point = point,
				twice = function(n) return n * 2 end,
			}
			local converted = js.tojs(value)
			return g.JSON.stringify(value) .. '|' .. converted.twice(21) .. '|' .. tostring(converted.date == value.date)`);
		const [text, twice, same] = json.split('|', 3);
		expect(JSON.parse(text ?? '')).toEqual({
			holes: { 1: 'a', 3: 'c' },
			numbers: { 2.5: 'half', 10: 'ten' },
			floats: [0.1, 0, 1e300],
			text: 'héllo ✓',
			date: '1970-01-01T00:00:00.000Z',
			point: { x: 1, y: 2 },
		});
		expect([twice, same]).toEqual(['42', 'true']);
	});

	it('returns the right result after a conversion that failed partway was caught', async () => {
		expect(await run(`${js}
			pcall(g.JSON.stringify, 1, coroutine.create(print))
			pcall(js.tolua, g.JSON.parse(string.rep('[', 150) .. string.rep(']', 150)))
			return 'ok'`)).toBe('ok');
	});

	it('refuses to convert a table that contains itself', async () => {
		await expect(run(`${js}
			local loop = {}
			loop.self = loop
			return g.JSON.stringify(loop)`)).rejects.toThrow('nested too deeply (or recursive)');
	});

	it('calls methods with either obj:method() or obj.method()', async () => {
		expect(await run(`${js}
			local url = js.new(g.URL, 'https://example.com/?q=lua')
			return url.searchParams:get('q') .. url.searchParams.get('q')`)).toBe('lualua');
	});

	it('passes Lua functions to JavaScript as callbacks', async () => {
		expect(await run(`${js}
			local doubled = g.JSON.parse('[1, 2, 3]'):map(function(v) return v * 2 end)
			return doubled:join(',')`)).toBe('2,4,6');
	});

	it('preserves a leading UTF-8 BOM in response bytes', async () => {
		expect(await run(`${js}
			local body = string.char(239, 187, 191) .. 'ok'
			return tostring(js.frombytes(worker.Response.new(body):arrayBuffer()) == body)`)).toBe('true');
	});

	it('keeps header pairs and respects explicit content types', async () => {
		expect(await run(`${js}
			local headers = { { 'x-test', 'hello' } }
			local text = worker.Response.text('ok', { headers = headers })
			headers[2] = { 'Content-Type', 'custom/type' }
			local html = worker.Response.html('ok', { headers = headers })
			return text.headers:get('x-test') .. '|' .. text.headers:get('content-type') .. '|' .. html.headers:get('content-type')`))
			.toBe('hello|text/plain;charset=UTF-8|custom/type');
	});

	it('keeps binary strings intact through js.tobytes and js.frombytes', async () => {
		expect(await run(`${js}
			local bytes = {}
			for i = 0, 255 do bytes[#bytes + 1] = string.char(i) end
			local original = table.concat(bytes)
			local response = worker.Response.new(original)
			local copy = js.frombytes(response:arrayBuffer())
			return tostring(copy == original) .. ' ' .. #copy`)).toBe('true 256');
	});

	it('converts JavaScript values to Lua tables deeply with js.tolua', async () => {
		expect(await run(`${js}
			local t = js.tolua(g.JSON.parse('{"list":[1,{"x":2}]}'))
			return type(t) .. type(t.list) .. t.list[2].x`)).toBe('tabletable2');
	});

	it('converts large and deeply nested values with js.tolua, and refuses ones nested too deeply', async () => {
		expect(await run(`${js}
			local big = js.tolua(g.JSON.parse(g.JSON.stringify(g.Array:from({ length = 500 }, function(_, i) return { ['ké' .. i] = i } end))))
			local deep = js.tolua(g.JSON.parse(string.rep('[', 90) .. '7' .. string.rep(']', 90)))
			for _ = 1, 90 do deep = deep[1] end
			local ok, err = pcall(js.tolua, g.JSON.parse(string.rep('[', 150) .. string.rep(']', 150)))
			return #big .. ' ' .. big[500]['ké499'] .. ' ' .. deep .. ' ' .. tostring(ok) .. ' ' .. tostring(err):match('nested too deeply')`))
			.toBe('500 499 7 false nested too deeply');
	});
});

describe('promises', () => {
	it('waits for promises a call returns', async () => {
		expect(await run(`${js}
			local response = worker.Response.text('body')
			return response:text() .. ' ' .. g.Promise:resolve(42)`)).toBe('body 42');
	});

	it('waits inside coroutines the Lua code runs itself', async () => {
		expect(await run(`${js}
			local results = {}
			local co = coroutine.wrap(function()
				results[#results + 1] = g.Promise:resolve('a')
				coroutine.yield('own yield')
				results[#results + 1] = g.Promise:resolve('b')
			end)
			local yielded = co()
			co()
			return yielded .. ' ' .. table.concat(results)`)).toBe('own yield ab');
	});

	it('waits from inside pcall, metamethods, iterators and tail calls, and continues where it left off', async () => {
		expect(await run(`${js}
			local P = g.Promise
			local out = {}
			local ok, value = pcall(function() return P:resolve('pcall') end)
			out[#out + 1] = value
			local lazy = setmetatable({}, { __index = function(_, key) return P:resolve(key) end })
			out[#out + 1] = lazy.index
			for item in function(_, last) if not last then return P:resolve('iterator') end end do out[#out + 1] = item end
			local function tail() return js.await(P:resolve('tail')) end
			out[#out + 1] = tail()
			local co = coroutine.wrap(function(first) local second = coroutine.yield(first .. P:resolve('!')) return second end)
			out[#out + 1] = co('co')
			out[#out + 1] = co('done')
			for i = 1, 3 do out[#out + 1] = P:resolve(i) end
			return table.concat(out, ',')`)).toBe('pcall,index,iterator,tail,co!,done,1,2,3');
	});

	it('raises a rejection as a Lua error that pcall catches', async () => {
		expect(await run(`${js}
			local ok, err = pcall(function() return g.Promise:reject(js.new(g.Error, 'nope')) end)
			return tostring(ok) .. ' ' .. tostring(err.message)`)).toBe('false nope');
	});

	it('runs functions concurrently with worker.all', async () => {
		expect(await run(`${js}
			local order = {}
			local a, b = worker.all(
				function() worker.sleep(20) order[#order + 1] = 'slow' return 1 end,
				function() worker.sleep(1) order[#order + 1] = 'fast' return 2 end
			)
			return a .. b .. ' ' .. table.concat(order, ',')`)).toBe('12 fast,slow');
	});

	it('explains why it cannot wait inside a C function', async () => {
		expect(await run(`${js}
			local ok, err = pcall(table.sort, { 2, 1 }, function(a, b) return js.await(g.Promise:resolve(a < b)) end)
			return err`)).toContain('Lua cannot yield across C functions');
	});
});

describe('errors', () => {
	it('raises JavaScript exceptions as their error objects', async () => {
		expect(await run(`${js}
			local ok, err = pcall(g.JSON.parse, '{bad')
			return tostring(js.instanceof(err, g.SyntaxError)) .. ' ' .. err.name`)).toBe('true SyntaxError');
	});

	describe('stacks', () => {
		const worker = luaWorker([
			'local Thing = {}',
			'function Thing.explode(t) local value = t.missing; return value.field end',
			'local function helper(t) local result = Thing.explode(t); return result end',
			'return { fetch = function(request, env)',
			'  if request.url:find("/later") then local value = env.LATER(); return value end',
			'  if request.url:find("/now") then local value = env.NOW(); return value end',
			'  local result = helper({}); return result',
			'end }',
		].join('\n'));
		const env = {
			NOW: () => {
				throw new TypeError('now');
			},
			LATER: async () => {
				await Promise.resolve();
				throw new RangeError('later');
			},
		};
		async function thrown(path: string): Promise<Error> {
			return rejection(worker.handlers.fetch(new Request(`http://localhost${path}`), env, {}));
		}

		it('throws Lua errors as LuaErrors, with their Lua frames in V8\'s format', async () => {
			const error = await thrown('/');
			expect(error).toBeInstanceOf(LuaError);
			expect(error.message).toBe('main.lua:2: attempt to index a nil value (local \'value\')');
			// named by the calling code, or by the module that holds the function (main.fetch)
			expect(error.stack?.split('\n').slice(0, 4)).toEqual([
				'LuaError: main.lua:2: attempt to index a nil value (local \'value\')',
				'    at explode (main.lua:2)',
				'    at helper (main.lua:3)',
				'    at main.fetch (main.lua:7)',
			]);
		});

		it('puts the Lua frames a JavaScript error passed through in place of the wasm frames that ran them', async () => {
			const error = await thrown('/now');
			expect(error).toBeInstanceOf(TypeError);
			const lines = error.stack?.split('\n') ?? [];
			expect(lines[0]).toBe('TypeError: now');
			expect(lines[1]).toContain('runtime.test.ts');
			expect(lines).toContain('    at main.fetch (main.lua:6)');
			expect(lines.filter(line => line.includes('wasm://'))).toEqual([]);
		});

		it('adds the Lua frames after the frames of a promise\'s rejection', async () => {
			const error = await thrown('/later');
			expect(error).toBeInstanceOf(RangeError);
			const lines = error.stack?.split('\n') ?? [];
			expect(lines[0]).toBe('RangeError: later');
			const lua = lines.indexOf('    at main.fetch (main.lua:5)');
			expect(lua).toBeGreaterThan(1);
			expect(lines.slice(1, lua).some(line => line.includes('runtime.test.ts'))).toBe(true);
		});
	});

	it('rejects a main module that does not return a table', async () => {
		const worker = luaWorker('return 42');
		await expect(worker.handlers.fetch(new Request('http://localhost/'), {}, {})).rejects.toThrow('must return a table of handlers, not number');
	});

	it('rejects handler results that are not Responses', async () => {
		const worker = luaWorker('return { fetch = function() return 42 end }');
		await expect(worker.handlers.fetch(new Request('http://localhost/'), {}, {})).rejects.toThrow('must return a Response or a string, not number');
	});
});

describe('handlers', () => {
	it('keeps module state between requests, as a JavaScript Worker does', async () => {
		const worker = luaWorker('local count = 0\nreturn { fetch = function() count = count + 1; return tostring(count) end }');
		await worker.handlers.fetch(new Request('http://localhost/'), {}, {});
		const response = await worker.handlers.fetch(new Request('http://localhost/'), {}, {});
		expect(await response.text()).toBe('2');
	});

	it('serves requests concurrently while each waits', async () => {
		const worker = luaWorker(`local worker = require('worker')
			return { fetch = function(request) local ms = tonumber(request.headers:get('ms')); worker.sleep(ms); return tostring(ms) end }`);
		const finished: string[] = [];
		await Promise.all(['30', '1'].map(async (ms) => {
			const response = await worker.handlers.fetch(new Request('http://localhost/', { headers: { ms } }), {}, {});
			finished.push(await response.text());
		}));
		expect(finished).toEqual(['1', '30']);
	});

	it('gives handlers the env bindings', async () => {
		const worker = luaWorker('return { fetch = function(request, env) return env.GREETING .. \' \' .. env.KV:get(\'name\') end }');
		const env = { GREETING: 'hello', KV: { get: async (key: string) => `${key}!` } };
		const response = await worker.handlers.fetch(new Request('http://localhost/'), env, {});
		expect(await response.text()).toBe('hello name!');
	});

	it('runs scheduled and queue handlers', async () => {
		const seen: unknown[] = [];
		const worker = luaWorker(`return {
			scheduled = function(controller, env) env.record(controller.cron) end,
			queue = function(batch, env) for _, message in ipairs(batch.messages) do env.record(message.body) end end,
		}`);
		const env = {
			record: (value: unknown) => {
				seen.push(value);
			},
		};
		await worker.handlers.scheduled({ cron: '* * * * *' }, env, {});
		await worker.handlers.queue({ messages: [{ body: 'one' }, { body: 'two' }] }, env, {});
		expect(seen).toEqual(['* * * * *', 'one', 'two']);
	});
});

describe('the router', () => {
	const router = luaWorker(`local Router = require('worker.router')
		local Response = require('worker').Response
		return Router.new()
			:get('/users/:id', function(_, route) return Response.json({ id = route.params.id }) end)
			:get('/files/*', function(_, route) return Response.text(route.params['*']) end)
			:post('/users', function(request) return Response.text(request:text(), { status = 201 }) end)`);

	async function fetch(path: string, init?: RequestInit): Promise<Response> {
		return router.handlers.fetch(new Request(`http://localhost${path}`, init), {}, {});
	}

	it('captures parameters and the rest of the path', async () => {
		const user = await fetch('/users/a%20b');
		expect(await user.json()).toEqual({ id: 'a b' });
		const file = await fetch('/files/a/b/c.txt');
		expect(await file.text()).toBe('a/b/c.txt');
		const url = await fetch('/files/https://example.com/a//b/');
		expect(await url.text()).toBe('https://example.com/a//b/');
	});

	it('matches the method, answering HEAD with GET routes', async () => {
		const created = await fetch('/users', { method: 'POST', body: 'new' });
		expect(created.status).toBe(201);
		expect(await created.text()).toBe('new');
		const head = await fetch('/users/1', { method: 'HEAD' });
		expect(head.status).toBe(200);
		const wrongMethod = await fetch('/users', { method: 'GET' });
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.get('allow')).toBe('POST');
		const missing = await fetch('/elsewhere');
		expect(missing.status).toBe(404);
	});

	it('names the methods a path does answer in a 405, once each', async () => {
		const worker = luaWorker(`local Router = require('worker.router')
			local function answer() return 'ok' end
			return Router.new():get('/items/:id', answer):put('/items/:id', answer):get('/items/*', answer):delete('/other', answer)`);
		const response = await worker.handlers.fetch(new Request('http://localhost/items/1', { method: 'POST' }), {}, {});
		expect(response.status).toBe(405);
		expect(response.headers.get('allow')).toBe('GET, HEAD, PUT');
	});

	it('takes the first route added that matches, whether or not it has parameters', async () => {
		const ordered = luaWorker(`local Router = require('worker.router')
			local Response = require('worker').Response
			return Router.new()
				:get('/a/b', function() return Response.text('static before') end)
				:get('/a/:x', function(_, route) return Response.text('param ' .. route.params.x) end)
				:get('/a/c', function() return Response.text('static after') end)
				:post('/a/d', function() return Response.text('post') end)
				:any('/a/*', function() return Response.text('any') end)
				:put('/a/d', function() return Response.text('put') end)`);
		const get = async (path: string, method = 'GET') => {
			const response = await ordered.handlers.fetch(new Request(`http://localhost${path}`, { method }), {}, {});
			return response.text();
		};
		expect(await get('/a/b')).toBe('static before');
		expect(await get('/a/c')).toBe('param c');
		expect(await get('/a//b/')).toBe('static before');
		expect(await get('/a/b?x=/a/c#/a/c')).toBe('static before');
		expect(await get('/a/c/#top')).toBe('param c');
		expect(await get('/a/d', 'POST')).toBe('post');
		expect(await get('/a/d', 'PUT')).toBe('any');
	});

	it('supports common HTTP verbs including HEAD and QUERY, plus custom verbs via on()', async () => {
		const verbs = luaWorker(`local Router = require('worker.router')
			local Response = require('worker').Response
			return Router.new()
				:head('/items', function() return Response.text('', { headers = { ['x-method'] = 'HEAD' } }) end)
				:get('/items', function() return Response.text('list') end)
				:put('/items/:id', function(_, route) return Response.text('put ' .. route.params.id) end)
				:patch('/items/:id', function(_, route) return Response.text('patch ' .. route.params.id) end)
				:delete('/items/:id', function(_, route) return Response.text('delete ' .. route.params.id) end)
				:options('/items', function() return Response.new(nil, { status = 204 }) end)
				:query('/items', function(request)
					local body = request:json()
					return Response.json({ matched = body.filter })
				end)
				:on('PURGE', '/cache/:key', function(_, route) return Response.text('purged ' .. route.params.key) end)`);

		const send = (path: string, init?: RequestInit) => verbs.handlers.fetch(new Request(`http://localhost${path}`, init), {}, {});
		const text = async (path: string, init?: RequestInit) => {
			const response = await send(path, init);
			return response.text();
		};

		const head = await send('/items', { method: 'HEAD' });
		expect(head.status).toBe(200);
		expect(head.headers.get('x-method')).toBe('HEAD');
		expect(await text('/items')).toBe('list');
		expect(await text('/items/42', { method: 'PUT' })).toBe('put 42');
		expect(await text('/items/42', { method: 'PATCH' })).toBe('patch 42');
		expect(await text('/items/42', { method: 'DELETE' })).toBe('delete 42');
		const options = await send('/items', { method: 'OPTIONS' });
		expect(options.status).toBe(204);

		const query = await send('/items', {
			method: 'QUERY',
			body: JSON.stringify({ filter: 'active' }),
			headers: { 'content-type': 'application/json' },
		});
		expect(query.status).toBe(200);
		expect(await query.json()).toEqual({ matched: 'active' });

		const purge = await send('/cache/home', { method: 'PURGE' });
		expect(purge.status).toBe(200);
		expect(await purge.text()).toBe('purged home');
	});
});

describe('router middleware and queries', () => {
	const router = luaWorker(`local Router = require('worker.router')
		local Response = require('worker').Response
		return Router.new()
			:use(function(request, _, next)
				if request.headers:get('authorization') ~= 'yes' then
					return Response.text('Unauthorized', { status = 401 })
				end
				local response = next()
				response.headers:set('x-checked', 'yes')
				return response
			end)
			:get('/search', function(_, route) return Response.json({ q = route.query.q, path = route.url.pathname }) end)
			:get('/plain', function() return 'plain text' end)`);

	it('answers early from middleware, and reads the query and URL', async () => {
		const denied = await router.handlers.fetch(new Request('http://localhost/search?q=a'), {}, {});
		expect(denied.status).toBe(401);
		const allowed = await router.handlers.fetch(new Request('http://localhost/search?q=a+b%21&q=c', { headers: { authorization: 'yes' } }), {}, {});
		expect(await allowed.json()).toEqual({ q: 'a b!', path: '/search' });
	});

	it('gives a URL without a query no parameters, rather than reading the URL as one', async () => {
		const response = await router.handlers.fetch(new Request('http://localhost/search', { headers: { authorization: 'yes' } }), {}, {});
		expect(await response.json()).toEqual({ path: '/search' });
		expect(await run(`${js}
			local function names(text)
				local found = {}
				for name in pairs(worker.query(text)) do found[#found + 1] = name end
				table.sort(found)
				return table.concat(found, ',')
			end
			return table.concat({ names('https://example.com/a=b'), names('/a=b'), names('a=1&b=2'), names('/p?c=3#d=4') }, '|')`)).toBe('||a,b|c');
	});

	it('reads no query from a fragment', async () => {
		expect(await run(`${js}
			local query = worker.query('https://example.com/p#?admin=1')
			local safe = worker.query('/p?safe=1#&admin=true')
			return tostring(query.admin) .. ' ' .. safe.safe .. ' ' .. tostring(safe.admin)`)).toBe('nil 1 nil');
	});

	it('gives middleware a Response for a route that returns a string', async () => {
		const response = await router.handlers.fetch(new Request('http://localhost/plain', { headers: { authorization: 'yes' } }), {}, {});
		expect(response.headers.get('x-checked')).toBe('yes');
		expect(response.headers.get('content-type')).toBe('text/plain;charset=UTF-8');
		expect(await response.text()).toBe('plain text');
	});
});

describe('router middleware and the path', () => {
	const router = luaWorker(`local Router = require('worker.router')
		local Response = require('worker').Response
		local function guard(_, route, next)
			return Response.text('denied ' .. route.path, { status = 401 })
		end
		return Router.new()
			:use(function(_, route, next)
				-- a guard written against the path, as an application's own would be
				if route.url.pathname:find('^/internal/') then
					return Response.text('denied ' .. route.url.pathname, { status = 401 })
				end
				return next()
			end)
			:use('/admin', guard)
			:get('/admin', function() return 'admin home' end)
			:get('/admin/stats', function() return 'stats' end)
			:get('/admin/:page', function() return 'page' end)
			:get('/:section/settings', function(_, route) return route.params.section .. ' settings' end)
			:get('/internal/keys', function() return 'keys' end)
			:get('/administrator', function() return 'someone else' end)
			:get('/where', function(_, route) return route.path .. ' ' .. route.url.pathname .. ' ' .. route.url.search end)`);

	async function fetch(path: string): Promise<string> {
		const response = await router.handlers.fetch(new Request(`http://localhost${path}`), {}, {});
		return `${response.status} ${await response.text()}`;
	}

	it('shows middleware the path the routes match, however the request spelled it', async () => {
		for (const path of ['/admin/stats', '//admin/stats', '/admin//stats', '/admin/stats/', '///admin///stats//', String.raw`/\admin/stats`, '/x/..//admin/stats']) {
			expect(await fetch(path), path).toBe('401 denied /admin/stats');
		}
		for (const path of ['/internal/keys', '//internal/keys', '/internal//keys/']) {
			expect(await fetch(path), path).toBe('401 denied /internal/keys');
		}
		expect(await fetch('//where/?a=1')).toBe('200 /where /where ?a=1');
	});

	it('runs middleware with a prefix for that path and those under it only', async () => {
		expect(await fetch('/admin')).toBe('401 denied /admin');
		expect(await fetch('//admin/')).toBe('401 denied /admin');
		expect(await fetch('/admin/anything')).toBe('401 denied /admin/anything');
		expect(await fetch('/administrator')).toBe('200 someone else');
		expect(await fetch('/users/settings')).toBe('200 users settings');
		// a parameter is decoded, so an encoded prefix would reach the route as admin without this
		expect(await fetch('/%61dmin/settings')).toBe('401 denied /%61dmin/settings');
	});
});

// Requests that got past the middleware of other routers (Hono, @fastify/middie, @fastify/express, h3, @koa/router)
describe('router middleware against paths spelled to avoid it', () => {
	const router = luaWorker(`local Router = require('worker.router')
		local Response = require('worker').Response
		local function guard()
			return Response.text('denied', { status = 401 })
		end
		return Router.new()
			:use('/admin/*', guard)
			:use('internal/', guard)
			:use('/tenants/:id/admin', guard)
			:use('/100%25', guard)
			:use('/files/private', guard)
			:get('/:section/settings', function(_, route) return route.params.section .. ' settings' end)
			:get('/tenants/:id/admin', function() return 'tenant admin' end)
			:get('/tenants/:id/admin/keys', function() return 'tenant keys' end)
			:get('/tenants/:id/about', function(_, route) return 'about ' .. route.params.id end)
			:get('/100%25/off', function() return 'discount' end)
			:get('/files/*', function(_, route) return 'file ' .. route.params['*'] end)
			:get('/admin-public/info', function() return 'public' end)
			:get('/internal', function() return 'internal' end)`);

	async function fetch(path: string, method = 'GET'): Promise<string> {
		// a Request tidies its URL and method, and the router must be safe with both as they were sent
		const request = new Request('http://localhost/');
		Object.defineProperties(request, { url: { value: `http://localhost${path}` }, method: { value: method } });
		const response = await router.handlers.fetch(request, {}, {});
		return `${response.status} ${await response.text()}`;
	}

	it('takes a prefix written as a pattern, with or without its slashes', async () => {
		for (const path of ['/admin', '/admin/settings', '/internal', '/internal/settings', '/tenants/a/admin', '/tenants/a/admin/keys', '/100%25/off']) {
			expect(await fetch(path), path).toBe('401 denied');
		}
		// a prefix ends at a segment's end
		expect(await fetch('/admin-public/info')).toBe('200 public');
		expect(await fetch('/administrator/settings')).toBe('200 administrator settings');
		expect(await fetch('/tenants/a/about')).toBe('200 about a');
	});

	it('guards a path that only decodes to one under the prefix', async () => {
		const paths = [
			'/%61dmin/settings',
			'/admin%2Fsettings',
			'/%61dmin%2Fsettings',
			'/admin%5C/settings',
			'/tenants/a%2Fb/admin',
			'/tenants/%61/%61dmin/keys',
			'/files/private%2Fkey',
			'/files/%70rivate/key',
			'/files//private/key',
			'/files/private%2F..%2Fpublic',
			// line ends and sequences that aren't percent-encoding at all
			'/admin/%0Asettings',
			'/admin/%E2%80%A8',
			'/admin/%',
			'/admin/%zz',
			'/%61dmin/%',
		];
		for (const path of paths) {
			expect(await fetch(path), path).toBe('401 denied');
		}
	});

	it('guards a path that a handler could resolve to one under the prefix', async () => {
		// the wildcard route would be handed '../admin/settings' and the like, to make a URL or a file path from
		const paths = [
			'/files/x%2F..%2F..%2Fadmin/settings',
			'/files/public%5C..%5Cprivate/key',
			'/files/%2E%2E%2Fadmin',
			'/files/x%2F.%2F',
			'/files/../admin/settings',
			String.raw`/files/x\..\private`,
			'/files/..',
		];
		for (const path of paths) {
			expect(await fetch(path), path).toBe('401 denied');
		}
		// dots that are part of a name resolve to nothing else
		expect(await fetch('/files/..hidden/a.b/...')).toBe('200 file ..hidden/a.b/...');
	});

	it('passes only a path that no handler sees as one under the prefix', async () => {
		// decoded once, by the middleware as by the routes
		expect(await fetch('/%2561dmin/settings')).toBe('200 %61dmin settings');
		expect(await fetch('/ADMIN/settings')).toBe('200 ADMIN settings');
		expect(await fetch('/admin;v=1/settings')).toBe('200 admin;v=1 settings');
		expect(await fetch('/files/public/key')).toBe('200 file public/key');
		// a parameter is never empty, so the tenant's routes don't match without one
		expect(await fetch('/tenants//admin')).toMatch(/^404 /);
		expect(await fetch('/tenants//admin/keys')).toMatch(/^404 /);
	});

	it('answers a method named for an object property as any other it has no route for', async () => {
		for (const method of ['__proto__', 'constructor', 'get']) {
			expect(await fetch('/internal', method), method).toBe('401 denied');
			expect(await fetch('/users/settings', method), method).toBe('405 Method Not Allowed');
		}
	});
});

describe('worker helpers', () => {
	it('reads JavaScript properties named for Lua keywords with a trailing underscore', async () => {
		expect(await run(`${js}
			local obj = g.JSON.parse('{"end": 5, "then": 1}')
			return obj.end_ .. ' ' .. obj.then_`)).toBe('5 1');
	});

	it('skips malformed cookies and trims long whitespace runs around the first equals sign', async () => {
		expect(await run(`${js}
			local gap = string.rep(' ', 4096)
			local c = worker.cookies.parse(gap .. 'bad; key' .. gap .. '=' .. gap .. 'a=b' .. gap .. '; empty=   ')
			return c.key .. '|' .. c.empty`)).toBe('a=b|');
	});

	it('parses and serializes cookies', async () => {
		expect(await run(`${js}
			local c = worker.cookies.parse('a=1; b="two%20words"; a=3')
			return c.a .. '|' .. c.b .. '|' .. worker.cookies.serialize('s', 'x y', { maxAge = 60, sameSite = 'Lax', secure = true })`))
			.toBe('1|two words|s=x%20y; Max-Age=60; SameSite=Lax; Secure');
	});

	it('refuses a cookie whose name or attributes would add attributes of their own', async () => {
		expect(await run(String.raw`${js}
			local results = {}
			for _, cookie in ipairs({
				{ 'id; Domain=evil.example', 'x' },
				{ 'id', 'x', { path = '/; Domain=evil.example' } },
				{ 'id', 'x', { domain = 'example.com\r\nSet-Cookie: other=1' } },
				{ 'id', 'x', { sameSite = 'None; Secure' } },
				{ '__Host-id', 'a;b', { path = '/', domain = 'example.com' } },
			}) do
				local ok, result = pcall(worker.cookies.serialize, table.unpack(cookie, 1, 3))
				results[#results + 1] = ok and result or 'error'
			end
			return table.concat(results, '|')`)).toBe('error|error|error|error|__Host-id=a%3Bb; Domain=example.com; Path=/');
	});

	it('encodes base64 and hex, keeping bytes intact', async () => {
		expect(await run(String.raw`${js}
			local bytes = '\0\255\254hi'
			assert(worker.base64.decode(worker.base64.encode(bytes)) == bytes)
			assert(worker.base64.decode(worker.base64.encode(bytes, true), true) == bytes)
			return worker.base64.encode(bytes) .. ' ' .. worker.base64.encode(bytes, true) .. ' ' .. worker.hex.encode(bytes)`))
			.toBe('AP/+aGk= AP_-aGk 00fffe6869');
	});

	it('encodes base64 and hex in Lua where Uint8Array lacks its methods for them, as in Node 24', async () => {
		const removed = [[Uint8Array, 'fromBase64'], [Uint8Array, 'fromHex'], [Uint8Array.prototype, 'toBase64'], [Uint8Array.prototype, 'toHex']] as const;
		const descriptors = removed.map(([owner, name]) => Object.getOwnPropertyDescriptor(owner, name));
		for (const [owner, name] of removed) {
			Reflect.deleteProperty(owner, name);
		}
		try {
			expect(await run(String.raw`${js}
				local all = {}
				for i = 0, 255 do all[#all + 1] = string.char(i) end
				all = table.concat(all)
				assert(worker.base64.decode(worker.base64.encode(all)) == all)
				assert(worker.base64.decode(worker.base64.encode(all, true), true) == all)
				assert(worker.hex.decode(worker.hex.encode(all)) == all)
				assert(worker.hex.decode('00FFfe') == '\0\255\254')
				assert(not pcall(worker.base64.decode, 'a$b='))
				assert(not pcall(worker.base64.decode, 'a+b/', true))
				assert(not pcall(worker.hex.decode, 'abc'))
				local out = {}
				for _, text in ipairs({ '', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar' }) do
					local encoded = worker.base64.encode(text)
					assert(worker.base64.decode(encoded) == text and worker.base64.decode((encoded:gsub('=', ''))) == text)
					out[#out + 1] = encoded
				end
				return table.concat(out, ' ') .. ' ' .. worker.base64.encode('\0\255\254hi', true) .. ' ' .. worker.hex.encode('\0\255\254hi')`))
				.toBe(' Zg== Zm8= Zm9v Zm9vYg== Zm9vYmE= Zm9vYmFy AP_-aGk 00fffe6869');
		} finally {
			for (const [index, [owner, name]] of removed.entries()) {
				const descriptor = descriptors[index];
				if (descriptor) {
					Object.defineProperty(owner, name, descriptor);
				}
			}
		}
	});

	it('hashes, signs and checks passwords', async () => {
		expect(await run(`${js}
			local hmac = worker.hex.encode(worker.crypto.hmac('sha256', 'key', 'The quick brown fox jumps over the lazy dog'))
			local stored = worker.password.hash('hunter2')
			return hmac .. ' ' .. tostring(worker.password.verify('hunter2', stored)) .. ' ' .. tostring(worker.password.verify('nope', stored))`))
			.toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8 true false');
	});

	it('reads a request body as chunks', async () => {
		const worker = luaWorker(`local worker = require('worker')
			return { fetch = function(request)
				local parts = {}
				for chunk in worker.chunks(request.body) do parts[#parts + 1] = chunk end
				return table.concat(parts)
			end }`);
		const response = await worker.handlers.fetch(new Request('http://localhost/', { method: 'POST', body: 'streamed body' }), {}, {});
		expect(await response.text()).toBe('streamed body');
	});

	it('streams a response from a producer', async () => {
		expect(await run(`${js}
			return worker.Response.stream(function(write)
				for i = 1, 3 do write(i) ; worker.sleep(1) end
			end)`)).toBe('123');
	});
});

describe('the bridge\'s fast paths', () => {
	it('carries non-ASCII strings both ways, short and longer than the scratch buffer', async () => {
		expect(await run(`${js}
			local short = g.JSON.parse('"héllo ✓"')
			local long = g.JSON.parse('"' .. string.rep('✓', 400) .. '"')
			local same = g.JSON.stringify(short) == '"héllo ✓"' and g.JSON.stringify(long) == '"' .. string.rep('✓', 400) .. '"'
			return #short .. ' ' .. #long .. ' ' .. tostring(same)`))
			.toBe('10 1200 true');
	});

	it('reads properties correctly after more distinct names than it caches', async () => {
		expect(await run(`${js}
			local obj = js.new(g.Object)
			for i = 1, 2500 do obj['k' .. i] = i end
			local sum = 0
			for i = 1, 2500 do sum = sum + obj['k' .. i] end
			return sum .. ' ' .. obj.k1 .. ' ' .. obj.k2500`)).toBe('3126250 1 2500');
	});

	it('maps keyword aliases to the keyword, cached or not', async () => {
		expect(await run(`${js}
			local obj = g.JSON.parse('{"do": 1, "end": 2}')
			obj.do_ = obj.do_ + 10
			return obj.do_ .. ' ' .. obj['do'] .. ' ' .. obj.end_`)).toBe('11 11 2');
	});

	it('converts nested JSON to tables, leaving other objects as JavaScript values', async () => {
		expect(await run(`${js}
			local t = js.tolua(g.JSON.parse('{"a": [1, {"b": [true, null, "x"]}], "n": null}'))
			local map = js.tolua(js.new(g.Map))
			return t.a[1] .. ' ' .. tostring(t.a[2].b[1]) .. ' ' .. tostring(t.a[2].b[2]) .. ' ' .. t.a[2].b[3]
				.. ' ' .. tostring(t.n) .. ' ' .. tostring(js.isvalue(map)) .. ' ' .. js.tolua(5)`))
			.toBe('1 true nil x nil true 5');
	});
});


describe('sorting without a comparison function', () => {
	it('orders integers, floats and strings as a comparison function does', async () => {
		expect(await run(`${js}
			local function less(a, b) return a < b end
			local long = string.rep('k', 45)
			local makers = {
				integers = function(x) return x % 50 - 25 end,
				extremes = function(x) return x % 2 == 0 and math.mininteger + x or math.maxinteger - x end,
				floats = function(x) return (x % 50 - 25) / 4 end,
				infinite = function(x) return x % 3 == 0 and 1/0 or x % 3 == 1 and -1/0 or x + 0.5 end,
				numbers = function(x) return x % 2 == 0 and x or x + 0.5 end,
				short = function(x) return 's' .. x % 50 end,
				bytes = function(x) return string.char(x % 3, x % 256) end,
				long = function(x) return long .. x % 50 end,
				strings = function(x) return x % 2 == 0 and long .. x or 's' .. x end,
			}
			local wrong = {}
			for name, make in pairs(makers) do
				for _, n in ipairs({ 0, 1, 2, 7, 8, 9, 16, 17, 31, 100, 1000 }) do
					local x, a, b = 7, {}, {}
					for i = 1, n do
						x = (x * 1103515245 + 12345) % 2147483648
						a[i] = make(x >> 8)
						b[i] = a[i]
					end
					table.sort(a)
					table.sort(b, less)
					for i = 1, n do
						if a[i] ~= b[i] or #a ~= n then wrong[#wrong + 1] = name .. n break end
					end
				end
			end
			return 'wrong: ' .. table.concat(wrong, ',')`)).toBe('wrong: ');
	});

	it('leaves what it can\'t compare, and tables with metamethods, to Lua', async () => {
		expect(await run(`${js}
			local _, mixed = pcall(table.sort, { 1, 'a', 2 })
			local _, tables = pcall(table.sort, { {}, {} })
			local store = { 3, 1, 2 }
			local proxy = setmetatable({}, {
				__index = store, __len = function() return 3 end, __newindex = function(_, k, v) store[k] = v end,
			})
			table.sort(proxy)
			pcall(table.sort, { 0/0, 1.5, 0/0, 0.5 })
			return mixed:match('attempt to compare') .. ' ' .. tables:match('attempt to compare') .. ' ' .. table.concat(store, ',')`))
			.toBe('attempt to compare attempt to compare 1,2,3');
	});
});

describe('calls that wait', () => {
	it('waits in a tail call, with varargs, in protected calls and in coroutines', async () => {
		expect(await run(`${js}
			local P = g.Promise
			local function tail(v) return P:resolve(v) end
			local function varargs(...) return P:resolve((select(2, ...))) end
			local ok, err = pcall(function() return P:reject('no') end)
			local co = coroutine.wrap(function(v) return coroutine.yield(tail(v)) end)
			local first = co('c')
			return table.concat({ tail('a'), varargs('x', 'b', 'y'), tostring(ok), err, first, co('d') }, ' ')`)).toBe('a b false no c d');
	});

	it('names the line that waits where Lua can\'t', async () => {
		expect(await run(`${js}
			local ok, err = pcall(table.sort, { 2, 1 }, function(a, b)
				return g.Promise:resolve(a < b)
			end)
			return tostring(ok) .. ' ' .. err`)).toMatch(/^false .*:\d+: cannot wait for a JavaScript promise here/);
	});
});

describe('reading a method again', () => {
	it('gives the method the object has now', async () => {
		expect(await run(`${js}
			local a, b = js.new(g.Object), js.new(g.Object)
			a.name, b.name = 'a', 'b'
			local source = "return function() { return this.name + '%s' }"
			local one = js.new(g.Function, source:format('1'))()
			local two = js.new(g.Function, source:format('2'))()
			a.f, b.f = one, one
			local out = { a:f(), a:f(), b:f() }
			local before = a.f
			a.f = two
			out[4], out[5], out[6] = a:f(), b:f(), before()
			a.f = 5
			out[7] = a.f
			a.f = nil
			out[8] = tostring(a.f)
			return table.concat(out, ' ')`)).toBe('a1 a1 b1 a2 b1 a1 5 nil');
	});

	it('gives the right method when a getter reads another from the same object', async () => {
		expect(await run(`${js}
			local obj = js.new(g.Object)
			local max, min = g.Math.max, g.Math.min
			obj.min = min
			obj.max = max
			g.Object:defineProperty(obj, 'pick', { get = function()
				local _ = obj.min
				collectgarbage()
				return max
			end })
			local first = obj.max(1, 2)
			return first .. ' ' .. obj.pick(1, 2) .. ' ' .. obj.min(1, 2) .. ' ' .. obj.pick(1, 2)`)).toBe('2 2 1 2');
	});
});

describe('object keys', () => {
	it('keeps each key its own across many objects, whatever its bytes', async () => {
		const names = Array.from({ length: 700 }, (_, i) => `k${i * 7919}`);
		const odd = ['', '__proto__', 'é', 'Ã©', 'constructor', 'x'.repeat(32), 'x'.repeat(33), '1', '日本'];
		const expected = Object.fromEntries([...names, ...odd].map(name => [name, `${name}!`]));
		const text = await run(`${js}
			local keys = js.tolua(g.JSON.parse([==[${JSON.stringify([...names, ...odd])}]==]))
			local rows = {}
			for i = 1, 3 do
				rows[i] = {}
				for _, key in ipairs(keys) do rows[i][key] = key .. '!' end
			end
			return worker.json.encode(rows)`);
		const sorted = (value: object) => Object.entries(value).toSorted(([left], [right]) => (left < right ? -1 : 1));
		expect((JSON.parse(text) as object[]).map(row => sorted(row))).toEqual(Array.from({ length: 3 }, () => sorted({ ...expected, ['__proto__']: '__proto__!' })));
	});
});
