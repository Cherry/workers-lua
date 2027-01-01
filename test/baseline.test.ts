// Checks that functions compiled by src/aot/baseline.ts give the interpreter's results.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
	afterEach,
	describe,
	expect,
	it,
} from 'vitest';

import { build } from '../src/build.js';
import { LuaVM } from '../src/runtime/lua-vm.js';
import { createWorker } from '../src/runtime/worker.js';
import { wasm } from './helpers.js';

import type { BuildResult } from '../src/build.js';

const fixture = path.resolve(import.meta.dirname, 'fixtures', 'baseline');
const dirs: string[] = [];

function project(main: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-lua-'));
	dirs.push(dir);
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'main.lua'), main);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/** The bytecode of each module, as the built worker.js reads it from modules.bin. */
function bytecode(result: BuildResult): Map<string, Uint8Array> {
	const source = fs.readFileSync(result.outFile, 'utf8');
	const index = JSON.parse(/const index = (\{[^}]*\});/.exec(source)?.[1] ?? '{}') as Record<string, [number, number]>;
	const bin = fs.readFileSync(result.dataFile);
	return new Map(Object.entries(index).map(([name, [offset, length]]) => [name, bin.subarray(offset, offset + length)]));
}

type Exports = Record<string, ((...args: unknown[]) => unknown) | undefined>;

// in the runtime the build linked compiled functions into, or the plain one
function load(modules: Map<string, Uint8Array>, result?: BuildResult): { vm: LuaVM; main: Exports; } {
	const runtime = result ? new WebAssembly.Module(fs.readFileSync(result.wasmFile)) : wasm;
	const vm = new LuaVM(runtime, { kernels: result?.kernelsFile ? new WebAssembly.Module(fs.readFileSync(result.kernelsFile)) : undefined });
	for (const [name, chunk] of modules) {
		vm.preload(name, chunk);
	}
	const main = vm.global('require')?.('main') as Exports;
	return { vm, main };
}

// What a project's run() returns in the interpreter and then compiled
async function runs(root: string): Promise<unknown[]> {
	const result = await build({ root, snapshot: false });
	const modules = bytecode(result);
	return [load(modules).main.run?.(), load(modules, result).main.run?.()];
}

const twice = (expected: string) => [expected, expected];

describe('compiled functions', () => {
	it('give the interpreter\'s results for every operation, metamethod, call, yield and error', async () => {
		const result = await build({ root: fixture, snapshot: false });
		expect(path.basename(result.wasmFile)).toBe('lua-core.wasm');
		expect(path.dirname(result.wasmFile)).toBe(path.join(fixture, 'build'));
		const modules = bytecode(result);
		const interpreted = load(modules).main.run?.();
		const compiled = load(modules, result);
		const output = compiled.main.run?.();
		expect(String(output)).not.toContain('E: ');
		// compare line by line so a failure shows the value that differs
		expect(String(output).split('\n')).toEqual(String(interpreted).split('\n'));
		expect(compiled.vm.compiledRuns()).toBeGreaterThan(1000);
	}, 60000);

	it('reads individual bytes, including replaced functions and out-of-range indices', async () => {
		const root = project(`
			local function read(s, i)
				local b = string.byte(s, i)
				return b or 'none'
			end
			return { run = function()
				local s = string.char(0, 127, 255)
				local out = {}
				for i = -4, 4 do out[#out + 1] = read(s, i) end
				out[#out + 1] = read(s:rep(200), 600)
				out[#out + 1] = read(s, '2')
				local saved = string.byte
				string.byte = function(_, i) return i + 10 end
				out[#out + 1] = read(s, 1)
				string.byte = saved
				return table.concat(out, ',')
			end }
		`);
		const result = await build({ root, snapshot: false });
		expect(load(bytecode(result), result).main.run?.()).toBe('none,0,127,255,none,0,127,255,none,255,127,11');
	});

	it('keeps what a function holds after a <close> variable\'s block ends, whatever its __close leaves on the stack', async () => {
		const root = project(`
			local function object(value)
				return setmetatable({ value = value }, { __close = function(self) self.value = nil end })
			end
			return { run = function()
				do local c <close> = object(37) local function f() end local v = 14 end
				local x = object(math.floor(2))
				do local c <close> = object(33) local v = -2 end
				local y = object(6)
				return x.value .. ' ' .. y.value
			end }
		`);
		const result = await build({ root, snapshot: false });
		const compiled = load(bytecode(result), result);
		expect(compiled.main.run?.()).toBe('2 6');
		expect(compiled.vm.compiledRuns()).toBeGreaterThan(0);
	});

	it('fills dense arrays while respecting bounds, sparse keys, and __newindex', async () => {
		const root = project(`
			return { run = function()
				local t = {}
				for i = 1, 1000 do t[i] = i end
				local last = t[1000]
				for i = 1, 999 do t[i] = 'a' end
				local first = t[1]
				for i = 1, 998 do t[i] = false end
				for i = 1, 500 do t[i] = nil end
				local writes = 0
				setmetatable(t, { __newindex = function() writes = writes + 1 end })
				for i = 1, 1002 do t[i] = true end
				local parts = {}
				for i = -2, 2 do parts[#parts + 1] = 'x' .. i end
				local sparse = {}
				for i = 1, 5, 2 do sparse[i] = i end
				return table.concat({ last, first, writes, tostring(t[1]), tostring(t[501]),
					table.concat(parts, ','), tostring(sparse[2]), sparse[5] }, ' ')
			end }
		`);
		const result = await build({ root, snapshot: false });
		const modules = bytecode(result);
		expect(load(modules, result).main.run?.()).toBe('1000 a 502 nil true x-2,x-1,x0,x1,x2 nil 5');
	}, 30000);

	it('run in a Worker started from a snapshot, through requests that await', async () => {
		const root = project(`
			local worker = require('worker')
			return {
				fetch = function(_, env)
					local parts = {}
					for i = 1, 5 do
						parts[#parts + 1] = env.KV:get('k' .. i) .. ':' .. i
					end
					return worker.Response.text(table.concat(parts, ','))
				end,
			}
		`);
		const result = await build({ root });
		expect(result.snapshot).toBe(true);
		expect(fs.readFileSync(result.outFile, 'utf8')).toContain('import wasm from "./lua-core.wasm";');
		const worker = createWorker({
			wasm: new WebAssembly.Module(fs.readFileSync(result.wasmFile)),
			snapshot: new Uint8Array(fs.readFileSync(result.dataFile)),
			main: 'main',
		});
		const env = { KV: { get: async (key: string) => `v${key}` } };
		const response = await worker.handlers.fetch(new Request('http://localhost/'), env, {});
		expect(await response.text()).toBe('vk1:1,vk2:2,vk3:3,vk4:4,vk5:5');
	}, 30000);

	it('go on in a loop whose body made the stack grow', async () => {
		// only a new state's stack is small enough for the first call to move it
		const root = project(`
			local function flatten(value, out)
				if type(value) == 'table' then
					for _, item in ipairs(value) do flatten(item, out) end
				else
					out[#out + 1] = tostring(value)
				end
			end
			return { run = function()
				local out, rows = {}, {}
				for i = 1, 5 do rows[i] = { i, { 'a', { 'b' }, 'c' } } end
				flatten(rows, out)
				return table.concat(out, ' ')
			end }
		`);
		const result = await build({ root, snapshot: false });
		const { main } = load(bytecode(result), result);
		expect(main.run?.()).toBe('1 a b c 2 a b c 3 a b c 4 a b c 5 a b c');
	}, 30000);

	it('go on after an error that a function called from JavaScript catches', async () => {
		// inside a coroutine, which JavaScript's calls run in, catching an error leaves none of the wasm frames
		const root = project(`
			return { run = function()
				local caught = 0
				for i = 1, 10 do
					if not pcall(error, 'e') then caught = caught + i end
				end
				return caught
			end }
		`);
		const result = await build({ root, snapshot: false });
		const { main } = load(bytecode(result), result);
		expect(main.run?.()).toBe(55);
	}, 30000);

	it('have the frames Lua has for functions compiled in place of a call', async () => {
		const root = project(`
			local seen = {}
			local function where()
				local names = {}
				for level = 3, 5 do
					local info = debug.getinfo(level, 'nl')
					names[#names + 1] = tostring(info.name) .. ':' .. info.currentline
				end
				seen[#seen + 1] = table.concat(names, '<')
			end
			local effects = {}
			-- calls from a metamethod, as a function that calls others isn't compiled in place
			local effect = setmetatable({}, { __index = function(_, name) local result = effects[name]() return result end })
			effects.where = where
			function effects.rename() debug.setlocal(4, 1, 40) end
			function effects.wait() return (coroutine.yield(1)) end
			local function inner(value) local _ = effect.where return value + 1 end
			local function outer(value) return (inner(value)) end
			local function fails(value) return value.missing.field end
			local function renames(value) local _ = effect.rename return value end
			local function renamed(value) return value + renames(0) + 2 end
			local function waits(value) return value + effect.wait end
			local function measure(text) return text:len() end
			function constructor(value) return value end
			return { run = function()
				local out = {}
				for i = 1, 2 do out[#out + 1] = outer(i) end
				for i = 1, 2 do out[#out + 1] = renamed(i) end
				for i = 1, 2 do out[#out + 1] = select(2, pcall(function() for _ = 1, 2 do fails({ i }) end end)) end
				local co = coroutine.wrap(function() local sum = 0 for i = 1, 3 do sum = sum + waits(i) end return sum end)
				out[#out + 1] = co() + co(10) + co(20) + co(30)
				for i = 1, 2 do out[#out + 1] = measure('abc') + constructor(i) end
				return table.concat(seen, ' ') .. '|' .. table.concat(out, ',')
			end }
		`);
		expect(await runs(root)).toEqual(twice('inner:17<outer:18<nil:27 inner:17<outer:18<nil:27'
			+ '|2,3,42,42,src/main.lua:19: attempt to index a nil value (field \'missing\'),src/main.lua:19: attempt to index a nil value (field \'missing\'),69,4,5'));
	});

	it('call the methods an object has now, after its class, metatable or fields change in a loop', async () => {
		const root = project(`
			local Base, Derived, Other = {}, {}, {}
			Base.__index, Derived.__index, Other.__index = Base, Derived, Other
			setmetatable(Derived, Base)
			function Base:name() return 'base' end
			function Other:name() return 'other' end
			return { run = function()
				local object, out = setmetatable({}, Derived), {}
				for i = 1, 9 do
					out[i] = object:name()
					if i == 1 then function Derived:name() return 'derived' end
					elseif i == 2 then object.name = function() return 'own' end
					elseif i == 3 then object.name = nil
					elseif i == 4 then Derived.name = nil
					elseif i == 5 then setmetatable(object, Other)
					elseif i == 6 then Other.__index = function() return function() return 'made' end end
					elseif i == 7 then Other.__index = Derived
					elseif i == 8 then for n = 1, 50 do Base['method' .. n] = n end Base.name = function() return 'grown' end end
				end
				return table.concat(out, ',')
			end }
		`);
		expect(await runs(root)).toEqual(twice('base,derived,own,derived,base,other,made,base,grown'));
	});

	it('run a function passed to another compiled in place, whichever it is, and close its loop\'s variable', async () => {
		const root = project(`
			local function find(list, fn)
				for i, value in ipairs(list) do if fn(value) then return i, value end end
				return 'none'
			end
			local function each(closed, fn)
				for value in function(_, last) return (last or 0) < 3 and (last or 0) + 1 or nil end, nil, nil, closed do
					if fn(value) then return value end
				end
			end
			return { run = function()
				local out, closed = {}, 0
				local function count(value) closed = closed + value return false end
				for round = 1, 3 do
					out[#out + 1] = find({ 5, 6, 7 }, function(value) return value > round + 4 end)
					out[#out + 1] = find({ 1 }, round == 2 and count or function() return true end)
					local closes = setmetatable({}, { __close = function() closed = closed + 100 end })
					out[#out + 1] = tostring(each(closes, function(value) return value == round end))
				end
				out[#out + 1] = tostring(pcall(each, nil, nil))
				return table.concat(out, ',') .. ' ' .. closed
			end }
		`);
		expect(await runs(root)).toEqual(twice('2,1,1,3,none,2,none,1,3,false 301'));
	});

	it('do what library functions do with any argument, and call what replaces them', async () => {
		const root = project(`
			local floor, max = math.floor, math.max
			local function all(...)
				local out = {}
				for i = 1, select('#', ...) do
					local value = select(i, ...)
					local ok, rounded = pcall(function() return floor(value) end)
					out[#out + 1] = (ok and math.type(rounded) or 'error') .. ':' .. type(value)
				end
				return table.concat(out, ',')
			end
			return { run = function()
				local out = { all(1, -1.5, 2^70, '3', 'x', nil, {}) }
				for _, pair in ipairs({ { 1, 1.0 }, { 1.0, 1 }, { 2, 1.5 }, { math.maxinteger, 2^63 }, { 10, 9.5 } }) do
					out[#out + 1] = tostring(max(pair[1], pair[2])) .. '/' .. tostring(math.min(pair[1], pair[2]))
				end
				for i = 1, 3 do
					out[#out + 1] = math.ceil(i - 0.5) .. ':' .. math.abs(-i) .. ':' .. math.sqrt(i * i) .. ':' .. ('abc'):byte(-i)
					if i == 2 then
						math.ceil = function() return 'ceil' end
						type = function() return 'type' end
					end
				end
				out[#out + 1] = type(1)
				local list = {}
				for i = 1, 3 do table.insert(list, i) end
				local watched = setmetatable({}, { __newindex = function(t, k, v) rawset(t, k, v * 2) end })
				for i = 1, 3 do table.insert(watched, i) end
				out[#out + 1] = table.concat(list) .. table.concat(watched) .. table.remove(list) .. #list
				return table.concat(out, ' ')
			end }
		`);
		expect(await runs(root)).toEqual(twice('integer:number,integer:number,float:number,integer:string,error:string,error:nil,error:table'
			+ ' 1/1 1.0/1.0 2/1.5 9.2233720368547758e+18/9223372036854775807 10/9.5 1:1:1.0:99 2:2:2.0:98 ceil:3:3.0:97 type 12324632'));
	});

	it('collect objects whose class has a finalizer, and keep a protected metatable', async () => {
		const root = project(`
			local collected = 0
			local Plain, Final = {}, { __gc = function() collected = collected + 1 end }
			Plain.__index = Plain
			local function make(class) return setmetatable({ 1 }, class) end
			return { run = function()
				for i = 1, 10 do make(i % 2 == 0 and Plain or Final) end
				collectgarbage()
				local locked = setmetatable({}, { __metatable = 'locked' })
				local ok, message = pcall(function() return setmetatable(locked, Plain) end)
				return collected .. ' ' .. tostring(ok) .. ' ' .. message
			end }
		`);
		expect(await runs(root)).toEqual(twice('5 false src/main.lua:10: cannot change a protected metatable'));
	});

	it('leave out main chunks', async () => {
		const root = project(`
			local t = {}
			for i = 1, 3 do t[i] = i end
			return { join = function(s) return s .. #t end }
		`);
		const result = await build({ root, snapshot: false });
		const { vm, main } = load(bytecode(result), result);
		expect(vm.compiledRuns()).toBe(0);
		expect(main.join?.('a')).toBe('a3');
		expect(vm.compiledRuns()).toBe(1);
	}, 30000);
});
