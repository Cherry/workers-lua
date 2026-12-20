import { describe, expect, it } from 'vitest';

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
