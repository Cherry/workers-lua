// Random Lua programs whose results don't depend on how Lua runs them: they loop a bounded number of times, and never
// show an address, a hash order or the border of a table with holes. Each returns a log of what it computed.
import { Random } from './random.js';

type Type = 'int' | 'float' | 'str' | 'bool' | 'ints' | 'rec';

interface Variable {
	name: string;
	type: Type;
	constant: boolean;
}

interface Fn {
	name: string;
	params: Type[];
	result: Type;
	vararg: boolean;
}

const TYPES: Type[] = ['int', 'int', 'int', 'float', 'float', 'str', 'bool', 'ints', 'rec'];
const INTS = ['0', '1', '2', '3', '-1', '-2', '7', '10', '63', '64', '-64', '100', '127', '128', '255', '256', '1000', '65535', '0x7fffffff', '-0x80000000', '0xffffffff', '1 << 53', '0x7fffffffffffffff', '1 << 63', '0x7ffffffffffffffe'];
const FLOATS = ['0.0', '-0.0', '0.5', '1.5', '-2.25', '3.0', '1e15', '2^53', '1e100', '1e308', '-1e308', '5e-324', '0.1', '1/0', '-1/0', '0/0', '9007199254740993.0', '9.2233720368547758e18', '-9.2233720368547758e18'];
const STRINGS = ['\'\'', '\'a\'', '\'abc\'', '\'hello world\'', '\'10\'', '\' 0x10 \'', '\'1e2\'', '\'-7\'', '\'a,b,,c\'', String.raw`'\0\255z'`, '\'%d+%s\'', '(\'long \'):rep(12)', '\'x=1, y=22\'', '\'nan\''];
const PATTERNS = ['%a+', '%d+', '%s*', '[^,]*', '(%w+)=(%w+)', '.', 'l+', '^a', 'c$', '%w-', '[a-c]', '%f[%w]%w+', '()', '(.)%1', '%b()', '[%s,]+', '.-,', '[^%s]+', 'o?r', '%z', '[%]x]', 'a*b?c-'];
const REPLACEMENTS = ['\'<%0>\'', '\'\'', '{ a = \'A\', l = \'L\', o = false }', 'function(c) return c and #c > 1 and \'!\' end', '\'%%\'', '\'%1%1\''];
const FORMATS = ['%d', '%5d', '%-5d|', '%05d', '%x', '%X', '%o', '%+d', '%i', '%c'];
const FLOAT_FORMATS = ['%.3f', '%g', '%e', '%.14g', '%10.2f', '%a', '%.0f', '%+.1e'];
const ARITHMETIC = ['+', '-', '*', '//', '%'];
const BITWISE = ['&', '|', '~', '<<', '>>'];
const COMPARE = ['<', '<=', '>', '>=', '==', '~='];

const PRELUDE = `
local log, steps = {}, 0
local function show(v, depth)
	local kind = math.type(v) or type(v)
	if kind == 'float' then
		if v ~= v then return 'nan' end
		return ('f%.17g'):format(v)
	elseif kind == 'integer' or kind == 'boolean' or kind == 'nil' then
		return tostring(v)
	elseif kind == 'string' then
		return ('%q'):format(v)
	elseif kind == 'table' and (depth or 0) < 3 then
		local parts = {}
		for k, item in next, v do parts[#parts + 1] = show(k, 3) .. '=' .. show(item, (depth or 0) + 1) end
		table.sort(parts)
		return '{' .. table.concat(parts, ',') .. '}'
	end
	return kind
end
local function out(...)
	local parts = table.pack(...)
	for i = 1, parts.n do parts[i] = show(parts[i]) end
	log[#log + 1] = table.concat(parts, ' ')
end
-- ends a program that would run too long, at the same step however it runs
local function step()
	steps = steps + 1
	if steps > 3000 then error('out of steps', 0) end
end
local function cut(s)
	if #s > 200 then return s:sub(1, 100) .. s:sub(-50) end
	return s
end
-- a table's or function's address differs from run to run
local function plain(v)
	if type(v) == 'table' or type(v) == 'function' then return 'object' end
	return v
end
-- text shows a NaN's sign, and which one two NaNs add up to is up to the engine, so every NaN has the same
local function unsigned(v)
	if v ~= v then return 0/0 end
	return v
end
local meta = {}
meta.__index = function(_, k) if k == 'z' then return 42 end return meta[k] end
meta.__add = function(a, b) return (rawget(type(a) == 'table' and a or b, 'x') or 1) + 1 end
meta.__sub = function() return 5 end
meta.__mul = function() return 2.5 end
meta.__idiv = function() return 3 end
meta.__mod = function() return 1 end
meta.__band = function() return 6 end
meta.__shl = function() return 8 end
meta.__unm = function() return -9 end
meta.__concat = function() return 'joined' end
meta.__len = function() return 4 end
meta.__eq = function(a, b) return rawget(a, 'x') == rawget(b, 'x') end
meta.__lt = function(a, b) return (type(a) == 'table' and a.x or 0) < (type(b) == 'table' and b.x or 0) end
meta.__le = function() return true end
meta.__call = function(_, v) return v end
meta.__close = function(self) out('closed', rawget(self, 'x')) end
meta.get = function(self, n) return self.x + n end
meta.set = function(self, v) self.x = v return self end
-- metamethods that yield, for code that waits partway through an instruction
local waiting = {}
waiting.__index = function(_, k) return coroutine.yield(k) end
waiting.__newindex = function(t, k, v) rawset(t, k, coroutine.yield(v)) end
waiting.__add = function(_, b) return coroutine.yield(b) end
waiting.__lt = function() return coroutine.yield('lt') end
waiting.__eq = function() return coroutine.yield('eq') end
waiting.__concat = function() return coroutine.yield('concat') end
waiting.__len = function() return coroutine.yield('len') end
waiting.__call = function(_, v) return coroutine.yield(v), v end
waiting.__close = function(_, e) out('closing', e, coroutine.yield('close')) end
local function waiter() return setmetatable({}, waiting) end
-- runs a coroutine to its end, answering each yield with a number
local driven = false
local function drive(f, ...)
	local co = coroutine.create(f)
	driven = true
	local results = table.pack(coroutine.resume(co, ...))
	local n = 0
	while coroutine.status(co) == 'suspended' do
		n = n + 1
		out('yielded', table.unpack(results, 1, results.n))
		if n > 12 then out('closed', coroutine.close(co)) break end
		results = table.pack(coroutine.resume(co, n))
	end
	driven = false
	out('ended', table.unpack(results, 1, results.n))
end
local calls = 0
-- where the program is, as the functions around a call tell it
local function where(first)
	for level = first or 2, (first or 2) + 2 do
		local info = debug.getinfo(level, 'nSl')
		if not info or info.what ~= 'Lua' then break end
		out(info.name, info.namewhat, info.currentline, (debug.getlocal(level, 1)))
	end
end
-- changes the first variable of a function around a call
local function assign(level)
	local name = debug.getlocal(level + 1, 1)
	if name and not name:find('^%(') and debug.getinfo(level + 1, 'S').what == 'Lua' then debug.setlocal(level + 1, 1, calls) end
end
-- has compiled code go on in the interpreter
local function watch() debug.sethook(function() end, '', 1000000) debug.sethook() end
-- the same from a metamethod, as a function that calls others isn't compiled in place of its own call
local effects = setmetatable({}, { __index = function(_, name)
	if name == 'where' then where(3)
	elseif name == 'watch' then watch()
	elseif name == 'yield' then calls = calls + (driven and coroutine.yield(calls) or 1)
	else assign(name + 1) end
	return 1
end })
local function object(x) return setmetatable({ x = x, f = 0.5, s = 'obj' }, meta) end
`;

class Generator {
	readonly #random: Random;
	readonly #lines: string[] = [];
	readonly #functions: Fn[] = [];
	readonly #kernels: { name: string; params: number; }[] = [];
	readonly #scopes: Variable[][] = [[]];
	#names = 0;
	#indent = 0;
	// of the function being written
	#vararg = false;
	#result: Type = 'int';
	// whether the kernel being written works on integers alone, as bitwise operators need
	#integers = false;

	constructor(seed: number) {
		this.#random = new Random(seed);
	}

	#name(prefix: string): string {
		this.#names++;
		return `${prefix}${this.#names}`;
	}

	#line(text: string): void {
		this.#lines.push('\t'.repeat(this.#indent) + text);
	}

	#declare(type: Type, name = this.#name('v'), constant = false): string {
		this.#scopes.at(-1)?.push({ name, type, constant });
		return name;
	}

	#variables(type: Type, writable = false): string[] {
		return this.#scopes.flat().filter(variable => variable.type === type && !(writable && variable.constant)).map(variable => variable.name);
	}

	// A variable of the type, or a new value when there is none
	#operand(type: Type): string {
		const variables = this.#variables(type);
		return variables.length > 0 ? this.#random.pick(variables) : `(${this.#literal(type)})`;
	}

	#block(body: () => void): void {
		this.#scopes.push([]);
		this.#indent++;
		body();
		this.#indent--;
		this.#scopes.pop();
	}

	// The body of a function nested in the one being written
	#nested(result: Type, body: () => void): void {
		const [vararg, outer] = [this.#vararg, this.#result];
		this.#vararg = false;
		this.#result = result;
		this.#block(body);
		this.#vararg = vararg;
		this.#result = outer;
	}

	#literal(type: Type): string {
		const random = this.#random;
		switch (type) {
			case 'int': {
				return random.chance(0.6) ? `(${random.int(-5, 20)})` : `(${random.pick(INTS)})`;
			}
			case 'float': {
				return `(${random.pick(FLOATS)})`;
			}
			case 'str': {
				return random.pick(STRINGS);
			}
			case 'bool': {
				return random.pick(['true', 'false']);
			}
			case 'ints': {
				return `{ ${Array.from({ length: random.int(0, 6) }, () => random.int(-9, 99)).join(', ')} }`;
			}
			default: {
				return random.chance(0.4) ? `object(${random.int(0, 9)})` : `{ x = ${random.int(0, 9)}, f = ${random.pick(FLOATS)}, s = ${random.pick(STRINGS)} }`;
			}
		}
	}

	#call(type: Type, depth: number): string | undefined {
		const choices = this.#functions.filter(fn => fn.result === type);
		if (choices.length === 0) {
			return undefined;
		}
		const fn = this.#random.pick(choices);
		const args = fn.params.map(param => this.#expression(param, depth - 1));
		if (this.#random.chance(0.05)) {
			args.pop();
		}
		if (fn.vararg) {
			for (let i = this.#random.int(0, 3); i > 0; i--) {
				args.push(this.#expression('int', 0));
			}
		}
		return `(${fn.name}(${args.join(', ')}))`;
	}

	// An expression that usually has the type, and sometimes another, for the errors and metamethods that leads to
	#expression(type: Type, depth: number): string {
		const random = this.#random;
		if (random.chance(0.01)) {
			return this.#expression(random.pick(TYPES), 0);
		}
		if (depth <= 0 || random.chance(0.25)) {
			return random.chance(0.8) ? this.#operand(type) : this.#literal(type);
		}
		if (random.chance(0.12)) {
			const call = this.#call(type, depth);
			if (call) {
				return call;
			}
		}
		const sub = (of: Type) => this.#expression(of, depth - 1);
		if (random.chance(0.05)) {
			return `(${sub('bool')} and ${sub(type)} or ${sub(type)})`;
		}
		const small = () => `(${random.int(-3, 8)})`;
		const text = () => `(${sub('str')})`;
		const choices: Record<Type, (() => string)[]> = {
			int: [
				() => `(${sub('int')} ${random.pick(ARITHMETIC)} ${sub('int')})`,
				() => `(${sub('int')} ${random.pick(ARITHMETIC)} ${random.int(-3, 9)})`,
				() => `(${sub('int')} ${random.pick(BITWISE)} ${sub('int')})`,
				() => `(${sub('int')} ${random.pick(BITWISE)} ${random.int(-2, 70)})`,
				() => `unsigned(-${sub('int')})`,
				() => `(~${sub('int')})`,
				() => `#${this.#operand('ints')}`,
				() => `#${text()}`,
				() => `(${this.#operand('ints')}[${random.chance(0.7) ? random.int(0, 6) : sub('int')}] or ${small()})`,
				() => `${this.#operand('rec')}.x`,
				() => `(${this.#operand('rec')}.z or 1)`,
				() => `(string.byte(${sub('str')}, ${small()}) or -1)`,
				() => `(${text()}:byte(${small()}) or -2)`,
				() => `math.max(${sub('int')}, ${sub('int')})`,
				() => `math.min(${sub('int')}, ${sub('int')}, ${small()})`,
				() => `(math.tointeger(${sub('float')}) or 0)`,
				() => `math.floor(${sub('int')})`,
				() => `(${text()}:find('${random.pick(PATTERNS)}') or 0)`,
				() => `select('#', ${sub('int')}, ${sub('str')})`,
				() => `object(${sub('int')}):get(${sub('int')})`,
				() => `(math.tointeger(tonumber(${sub('str')})) or 5)`,
				() => (this.#vararg ? '(select(\'#\', ...) + ((...) or 0))' : `(${sub('int')} + 1)`),
				() => `(utf8.len(${sub('str')}) or -1)`,
			],
			float: [
				() => `(${sub('float')} ${random.pick(ARITHMETIC)} ${sub('float')})`,
				() => `(${sub('float')} ${random.pick(ARITHMETIC)} ${sub('int')})`,
				() => `(${sub('int')} ${random.pick(ARITHMETIC)} ${sub('float')})`,
				() => `(${sub('int')} / ${sub('int')})`,
				() => `(${sub('float')} ^ ${random.pick(['2', '0.5', '3', '-1'])})`,
				() => `unsigned(-${sub('float')})`,
				() => `(${sub('int')} + 0.0)`,
				() => `${this.#operand('rec')}.f`,
				() => `unsigned(math.abs(${sub('float')}))`,
				() => `math.max(${sub('float')}, ${sub('int')})`,
				() => `math.fmod(${sub('float')}, 7.0)`,
				() => `math.sqrt(${sub('float')})`,
				() => `(math.modf(${sub('float')}))`,
			],
			str: [
				() => `cut(${sub('str')} .. ${sub('str')})`,
				() => `cut(${sub('str')} .. ${sub('int')} .. ${sub('str')})`,
				() => `cut(${sub('float')} .. ${sub('str')})`,
				() => `${text()}:sub(${small()}, ${small()})`,
				() => `string.sub(${sub('str')}, ${sub('int')})`,
				() => `tostring(plain(${sub(random.pick(['int', 'float', 'bool']))}))`,
				() => `('${random.pick(FORMATS)}'):format(${sub('int')})`,
				() => `string.format('${random.pick(FLOAT_FORMATS)}', ${sub('float')})`,
				() => `cut(string.format('%q %s %-8.3s|', ${sub('int')}, plain(${sub('str')}), (${sub('str')}):gsub('%z', '')))`,
				() => `cut((${text()}:gsub('${random.pick(PATTERNS)}', ${random.pick(REPLACEMENTS)}${random.pick(['', ', 1', ', 3'])})))`,
				() => `tostring(${text()}:match('${random.pick(PATTERNS)}') or 'none')`,
				() => `cut(table.concat(${this.#operand('ints')}, ${random.pick(['\',\'', '\'\''])}))`,
				() => `cut(${text()}:rep(${random.int(0, 4)}, '-'))`,
				() => `${text()}:${random.pick(['upper', 'lower', 'reverse'])}()`,
				() => `${this.#operand('rec')}.s`,
				() => `string.char(${random.int(0, 255)}, ${random.int(32, 126)})`,
			],
			bool: [
				() => `(${sub('int')} ${random.pick(COMPARE)} ${sub('int')})`,
				() => `(${sub('int')} ${random.pick(COMPARE)} ${small()})`,
				() => `(${small()} ${random.pick(COMPARE)} ${sub('int')})`,
				() => `(${sub('int')} ${random.pick(COMPARE)} ${sub('float')})`,
				() => `(${sub('float')} ${random.pick(COMPARE)} ${sub('int')})`,
				() => `(${sub('float')} ${random.pick(COMPARE)} ${sub('float')})`,
				() => `(${sub('str')} ${random.pick(COMPARE)} ${sub('str')})`,
				() => `(${this.#operand('rec')} ${random.pick(['==', '~='])} ${this.#operand('rec')})`,
				() => `(not ${sub('bool')})`,
				() => `(${sub('bool')} ${random.pick(['and', 'or'])} ${sub('bool')})`,
				() => `(${this.#operand('rec')}.${random.pick(['x', 's', 'q'])} == ${random.pick(['nil', '3', '\'obj\''])})`,
				() => `(type(${sub(random.pick(TYPES))}) == ${random.pick(['\'table\'', '\'number\'', '\'string\''])})`,
			],
			ints: [
				() => `{ ${sub('int')}, ${sub('int')}, ${sub('int')} }`,
				() => `{ table.unpack(${this.#operand('ints')}) }`,
				() => `table.move(${this.#operand('ints')}, 1, ${random.int(0, 3)}, 1, {})`,
				() => (this.#vararg ? '{ ... }' : `{ ${sub('int')} }`),
			],
			rec: [
				() => `object(${sub('int')})`,
				() => `{ x = ${sub('int')}, f = ${sub('float')}, s = ${sub('str')} }`,
				() => `object(${sub('int')}):set(${sub('int')})`,
			],
		};
		return random.pick(choices[type])();
	}

	#body(statements: number, depth: number): void {
		for (let i = 0; i < statements; i++) {
			this.#statement(depth);
		}
	}

	#loop(header: string, body: () => void): void {
		this.#line(header);
		this.#block(() => {
			this.#line('step()');
			const way = this.#random.next();
			if (way < 0.15) {
				const label = this.#name('continue');
				this.#line('do');
				this.#block(() => {
					body();
					this.#line(`if ${this.#expression('bool', 1)} then goto ${label} end`);
					this.#simple();
				});
				this.#line('end');
				this.#line(`::${label}::`);
				return;
			}
			body();
			if (way < 0.3) {
				this.#line(`if ${this.#expression('bool', 1)} then break end`);
			}
		});
		this.#line('end');
	}

	#simple(): void {
		const random = this.#random;
		const type = random.pick(TYPES);
		const choice = random.next();
		if (choice < 0.3) {
			// the variable isn't in scope in its own value
			const value = this.#expression(type, 2);
			this.#line(`local ${this.#declare(type)} = ${value}`);
			return;
		}
		if (choice < 0.55) {
			const targets = this.#variables(type, true);
			if (targets.length > 0) {
				this.#line(`${random.pick(targets)} = ${this.#expression(type, 3)}`);
			}
			return;
		}
		if (choice < 0.62) {
			const targets = this.#variables('int', true);
			if (targets.length > 1) {
				this.#line(`${targets.at(-1)}, ${targets.at(-2)} = ${this.#expression('int', 1)}, ${this.#expression('int', 1)}`);
			}
			return;
		}
		if (choice < 0.76) {
			this.#line(`out(${this.#expression(type, 2)}, ${this.#expression(random.pick(TYPES), 1)})`);
			return;
		}
		if (choice < 0.88) {
			const tables = this.#variables('ints');
			if (tables.length > 0) {
				const table = random.pick(tables);
				this.#line(random.pick([
					`${table}[#${table} + 1] = ${this.#expression('int', 2)}`,
					`table.insert(${table}, ${this.#expression('int', 1)})`,
					`table.insert(${table}, 1, ${this.#expression('int', 1)})`,
					`table.remove(${table})`,
					`table.remove(${table}, 1)`,
					`if #${table} > 1 then ${table}[2] = ${this.#expression('int', 2)} end`,
					`table.sort(${table})`,
					`table.sort(${table}, function(a, b) return a > b end)`,
					`if ${table}[1] then ${table}[1] = ${table}[1] + ${this.#expression('int', 1)} end`,
				]));
			}
			return;
		}
		const records = this.#variables('rec');
		if (records.length > 0) {
			const record = random.pick(records);
			this.#line(random.pick([
				`${record}.x = ${this.#expression('int', 2)}`,
				`${record}.f = ${this.#expression('float', 2)}`,
				`${record}.s = ${this.#expression('str', 2)}`,
				`${record}.x = ${record}.x + 1`,
				`${record}[${random.pick(['1', '\'x\'', '2.0', '\'extra\''])}] = ${this.#expression('int', 1)}`,
				`out(pcall(function() return ${record} ${random.pick(['+', '-', '*', '//', '%', '&', '<<', '..', '<', '<='])} ${random.pick([record, '3', '1.5'])} end))`,
				`out(pcall(function() return #${record}, -${record}, ${record}(7) end))`,
			]));
		}
	}

	#statement(depth: number): void {
		const random = this.#random;
		if (depth <= 0 || random.chance(0.55)) {
			this.#simple();
			return;
		}
		const inner = () => {
			this.#body(random.int(1, 3), depth - 1);
		};
		random.pick([
			() => {
				this.#line(`if ${this.#expression('bool', 2)} then`);
				this.#block(inner);
				if (random.chance(0.4)) {
					this.#line(`elseif ${this.#expression('bool', 2)} then`);
					this.#block(inner);
				}
				if (random.chance(0.6)) {
					this.#line('else');
					this.#block(inner);
				}
				this.#line('end');
			},
			() => {
				const name = this.#name('i');
				const range = random.pick([
					`1, ${random.int(0, 7)}`,
					`${random.int(-3, 9)}, ${random.int(-3, 9)}, ${random.pick(['-1', '2', '-3'])}`,
					'math.maxinteger - 2, math.maxinteger',
					'math.mininteger + 2, math.mininteger, -1',
					`1, #${this.#operand('str')} % 9`,
				]);
				this.#loop(`for ${name} = ${range} do`, () => {
					this.#declare('int', name, true);
					inner();
				});
			},
			() => {
				const name = this.#name('x');
				this.#loop(`for ${name} = ${random.pick(['0.0, 1, 0.25', '1.5, -1.5, -0.5', '1.0, 2.5', '0.1, 0.5, 0.1'])} do`, () => {
					this.#declare('float', name, true);
					inner();
				});
			},
			() => {
				const [i, item, sum] = [this.#name('i'), this.#name('v'), this.#name('v')];
				const source = this.#operand('ints');
				this.#line(`local ${sum} = 0`);
				this.#declare('int', sum);
				if (random.chance(0.5)) {
					// a copy, since the body may add to the table
					this.#loop(`for ${i}, ${item} in ipairs({ table.unpack(${source}) }) do`, () => {
						this.#declare('int', i, true);
						this.#declare('int', item);
						this.#line(`${sum} = ${sum} * 3 + ${item}`);
						inner();
					});
				} else {
					this.#line(`for ${i}, ${item} in ${random.pick(['pairs(', 'next, ('])}${source}) do if math.type(${item}) == 'integer' and math.type(${i}) == 'integer' then ${sum} = ${sum} + ${i} * ${item} end end`);
				}
			},
			() => {
				const name = this.#name('n');
				const count = random.int(1, 6);
				this.#line(`local ${name} = 0`);
				if (random.chance(0.5)) {
					this.#loop(`while ${name} < ${count} do`, () => {
						this.#line(`${name} = ${name} + 1`);
						inner();
					});
				} else {
					const condition = this.#expression('bool', 1);
					this.#line('repeat');
					this.#block(() => {
						this.#line('step()');
						this.#line(`${name} = ${name} + 1`);
						inner();
					});
					this.#line(`until ${name} >= ${count} or ${condition}`);
				}
			},
			() => {
				// a closure that shares its upvalues
				const [name, parameter] = [this.#name('f'), this.#name('p')];
				const result = random.pick(['int', 'str', 'float'] as const);
				this.#line(`local function ${name}(${parameter})`);
				this.#nested(result, () => {
					this.#declare('int', parameter);
					inner();
					this.#line(`return ${this.#expression(result, 2)}`);
				});
				this.#line('end');
				this.#line(`out(${name}(${this.#expression('int', 1)}), pcall(${name}, ${this.#expression(random.pick(TYPES), 1)}))`);
			},
			() => {
				const name = this.#name('co');
				this.#line(`local ${name} = coroutine.wrap(function()`);
				this.#nested('int', () => {
					const [i, got] = [this.#name('i'), this.#name('v')];
					this.#line(`for ${i} = 1, ${random.int(1, 5)} do`);
					this.#block(() => {
						this.#declare('int', i, true);
						this.#simple();
						this.#line(`local ${got} = coroutine.yield(${random.pick([this.#expression('int', 2), `${i}, 'two'`, ''])})`);
						this.#line(`out(${got})`);
					});
					this.#line('end');
				});
				this.#line('end)');
				this.#line(`for _ = 1, ${random.int(1, 5)} do step() out(pcall(${name}, ${this.#expression('int', 1)})) end`);
			},
			() => {
				this.#line('do');
				this.#block(() => {
					this.#line(`local ${this.#name('c')} <close> = object(${random.int(0, 99)})`);
					inner();
				});
				this.#line('end');
			},
			() => {
				this.#line('out(pcall(function()');
				this.#nested('int', () => {
					inner();
					this.#line(random.pick([`error(tostring(plain(${this.#expression('bool', 1)})))`, 'error({ x = 1 })', `return ${this.#expression('int', 2)}`, 'local t = nil; return t.x', `return ${this.#expression('str', 1)} + 1`]));
				});
				this.#line('end))');
			},
			() => {
				// closures over a loop's variables, called after it
				const [list, i, captured, called] = [this.#name('list'), this.#name('i'), this.#name('v'), this.#name('f')];
				this.#line(`local ${list} = {}`);
				this.#loop(`for ${i} = 1, ${random.int(1, 4)} do`, () => {
					this.#declare('int', i, true);
					this.#line(`local ${captured} = ${this.#expression('int', 1)}`);
					this.#declare('int', captured);
					this.#line(`${list}[#${list} + 1] = function(d) ${captured} = ${captured} + d * ${i} return ${captured} end`);
					inner();
				});
				this.#line(`for _, ${called} in ipairs(${list}) do out(${called}(1), ${called}(${this.#expression('int', 1)})) end`);
			},
			() => {
				// deep enough for compiled code to leave calls to the interpreter, or not
				const [name, levels] = [this.#name('deep'), this.#name('n')];
				const result = random.pick([`return ${name}(${levels} - 1, acc ~ ${levels})`, `return ${name}(${levels} - 1, acc + 1) + 1`, `local r = ${name}(${levels} - 1, acc) return r ~ ${levels}`]);
				this.#line(`local function ${name}(${levels}, acc)`);
				this.#nested('int', () => {
					this.#line(`if ${levels} <= 0 then return ${random.pick(['acc', 'acc + nil', '#tostring(acc)'])} end`);
					this.#line(result);
				});
				this.#line('end');
				this.#line(`out(pcall(${name}, ${random.pick([3, 158, 159, 160, 161, 180, 190])}, ${this.#expression('int', 1)}))`);
			},
			() => {
				const waiting = this.#name('w');
				this.#line('drive(function(...)');
				this.#nested('int', () => {
					this.#line(`local ${waiting} = waiter()`);
					for (let count = random.int(1, 4); count > 0; count--) {
						const wait = random.pick([
							`${waiting}.key`,
							`${waiting} + ${this.#expression('int', 1)}`,
							`(${waiting} < ${waiting})`,
							`(${waiting} == waiter())`,
							`${waiting} .. 'x' .. 1`,
							`#${waiting}`,
							`${waiting}(${this.#expression('int', 1)})`,
							`pcall(function(v) local r = coroutine.yield(v) if r > 2 then error('late') end return r end, ${this.#expression('int', 1)})`,
							'select(\'#\', coroutine.yield())',
						]);
						this.#line(random.pick([
							`out(${this.#expression('int', 1)}, ${wait})`,
							`local ${this.#declare('int')} = tonumber((${wait})) or 0`,
							`if ${wait} then ${waiting}.set = 1 end`,
							`for _ = 1, 2 do out(${wait}) end`,
							`do local ${this.#name('c')} <close> = waiter() out(${wait}) end`,
							`for a, b in function(_, k) k = (k or 0) + 1 if k < 4 then return k, coroutine.yield(k) end end do out(a, b, ${this.#expression('int', 0)}) end`,
						]));
					}
					if (random.chance(0.4)) {
						this.#line(`local ${this.#name('c')} <close> = waiter()`);
					}
					this.#line(random.pick([`return ${this.#expression('int', 1)}, ...`, `return ${waiting}(1)`, `return (${waiting}.last)`, 'error(\'ended\')']));
				});
				this.#line(`end, ${this.#expression('int', 0)})`);
			},
			() => {
				const [first, second, third] = [this.#name('v'), this.#name('v'), this.#name('v')];
				const table = this.#operand('ints');
				this.#line(`local ${first}, ${second}, ${third} = ${random.pick([`table.unpack(${table})`, `${this.#expression('int', 1)}, select(2, 1, table.unpack(${table}))`, `pcall(select, ${random.int(-1, 3)}, ${this.#expression('int', 1)}, 5)`, 'nil'])}`);
				this.#line(`out(${first}, ${second}, ${third}, table.unpack(${table}, 1, ${random.int(0, 5)}))`);
				this.#line(`out(#{ ${first} or 0, table.unpack(${table}) }, (table.unpack(${table})))`);
			},
			() => {
				this.#line(`if ${this.#expression('bool', 1)} then return ${this.#expression(this.#result, 2)} end`);
			},
		])();
	}

	#function(): void {
		const random = this.#random;
		const fn: Fn = {
			name: this.#name('fn'),
			params: Array.from({ length: random.int(0, 4) }, () => random.pick(TYPES)),
			result: random.pick(TYPES),
			vararg: random.chance(0.2),
		};
		const names = fn.params.map(() => this.#name('p'));
		this.#line(`local function ${fn.name}(${[...names, ...(fn.vararg ? ['...'] : [])].join(', ')})`);
		this.#vararg = fn.vararg;
		this.#result = fn.result;
		this.#block(() => {
			for (const [i, param] of fn.params.entries()) {
				this.#declare(param, names[i]);
			}
			this.#line('step()');
			this.#body(random.int(2, 7), 3);
			this.#line(`return ${this.#expression(fn.result, 3)}`);
		});
		this.#vararg = false;
		this.#line('end');
		this.#functions.push(fn);
		for (let i = 0; i < 3; i++) {
			const args = fn.params.map(param => this.#literal(random.chance(0.05) ? random.pick(TYPES) : param));
			this.#line(`out('${fn.name}', pcall(${[fn.name, ...args].join(', ')}))`);
		}
	}

	#numeric(depth: number, variables: string[]): string {
		const random = this.#random;
		if (depth <= 0 || random.chance(0.2)) {
			return random.chance(0.75) ? random.pick(variables) : this.#literal(this.#integers ? 'int' : random.pick(['int', 'float']));
		}
		const sub = () => this.#numeric(depth - 1, variables);
		if (this.#kernels.length > 0 && random.chance(0.12)) {
			const kernel = random.pick(this.#kernels);
			return `(${kernel.name}(${Array.from({ length: kernel.params }, sub).join(', ')}))`;
		}
		const operators = [
			() => `(${sub()} ${random.pick(ARITHMETIC)} ${sub()})`,
			() => `(${sub()} ${random.pick(ARITHMETIC)} ${random.pick([-9, -2, -1, 1, 2, 3, 7, 8, 100])})`,
			() => `(-${sub()})`,
		];
		if (this.#integers || random.chance(0.02)) {
			operators.push(
				() => `(${sub()} ${random.pick(BITWISE)} ${sub()})`,
				() => `(${sub()} ${random.pick(BITWISE)} ${random.int(-3, 66)})`,
				() => `(~${sub()})`,
			);
		} else {
			operators.push(
				() => `(${sub()} / ${sub()})`,
				() => `(${sub()} ^ ${random.pick(['2', '0.5', '3'])})`,
			);
		}
		return random.pick(operators)();
	}

	#condition(variables: string[]): string {
		const random = this.#random;
		const right = random.chance(0.4) ? String(random.int(-4, 9)) : this.#numeric(1, variables);
		const compare = `${this.#numeric(1, variables)} ${random.pick(COMPARE)} ${right}`;
		return random.chance(0.2) ? `not (${compare}) or ${random.pick(variables)} == 3` : compare;
	}

	#numericBody(depth: number, scope: string[], writable: string[]): void {
		const random = this.#random;
		const variables = [...scope];
		const targets = [...writable];
		this.#indent++;
		for (let i = random.int(1, 4); i > 0; i--) {
			const choice = random.next();
			if (choice < 0.25) {
				const name = this.#name('v');
				this.#line(`local ${name} = ${this.#numeric(2, variables)}`);
				variables.push(name);
				targets.push(name);
			} else if (choice < 0.6 || depth <= 0) {
				this.#line(`${random.pick(targets)} = ${this.#numeric(3, variables)}`);
			} else if (choice < 0.8) {
				this.#line(`if ${this.#condition(variables)} then`);
				this.#numericBody(depth - 1, variables, targets);
				if (random.chance(0.3)) {
					this.#line(`\tdo return ${this.#numeric(2, variables)} end`);
				}
				if (random.chance(0.5)) {
					this.#line('else');
					this.#numericBody(depth - 1, variables, targets);
				}
				this.#line('end');
			} else {
				const [name, count] = [this.#name('i'), this.#name('n')];
				const range = random.pick([`1, ${random.int(0, 9)}`, `${random.int(0, 9)}, 0, -2`, this.#integers ? '3, 0, -1' : '0.0, 1.0, 0.25', '0x7ffffffffffffffc, 0x7fffffffffffffff, 2', `${random.pick(variables)}, 3`]);
				// bounded however far away a variable starts
				this.#line(`local ${count} = 0`);
				this.#line(`for ${name} = ${range} do`);
				this.#line(`\t${count} = ${count} + 1`);
				this.#line(`\tif ${count} > 8 then break end`);
				this.#numericBody(depth - 1, [...variables, name], targets);
				this.#line('end');
			}
		}
		this.#indent--;
	}

	// A function of numbers alone, which compiles to a kernel
	#kernel(): void {
		const random = this.#random;
		const name = this.#name('k');
		const params = Array.from({ length: random.int(1, 4) }, () => this.#name('p'));
		this.#integers = random.chance(0.5);
		this.#line(`local function ${name}(${params.join(', ')})`);
		this.#numericBody(2, params, params);
		this.#line(`\treturn ${this.#numeric(2, params)}${random.chance(0.2) ? `, ${random.pick(params)}` : ''}`);
		this.#line('end');
		// calls between kernels nest, so only a few of them call others
		if (this.#integers && this.#kernels.length < 3) {
			this.#kernels.push({ name, params: params.length });
		}
		for (let i = 0; i < 6; i++) {
			const args = params.map(() => this.#literal(random.chance(0.03) ? 'str' : random.pick(this.#integers ? ['int'] : ['int', 'float'])));
			this.#line(`out('${name}', pcall(${[name, ...args].join(', ')}))`);
		}
	}

	// What a small function does besides its result: nothing, or what shows the frame it runs in
	#effect(): string {
		const random = this.#random;
		return random.chance(0.6) ? '' : `${random.pick([
			'where()',
			'calls = calls + 1',
			`assign(${random.int(1, 3)})`,
			'if driven then calls = calls + (coroutine.yield(calls) or 1) end',
			`if calls % 5 == ${random.int(0, 4)} then error('call ' .. calls) end`,
			`if calls % 7 == ${random.int(0, 6)} then error({ x = calls }) end`,
			'collectgarbage(\'step\')',
			'calls = calls + effects.where',
			'calls = calls + effects.yield',
			'calls = calls + effects.watch',
			`calls = calls + effects[${random.int(1, 3)}]`,
		])} `;
	}

	// Runs a loop that calls small functions: protected, or in a coroutine
	#run(body: () => void): void {
		const random = this.#random;
		const [start, end] = random.pick([['out(pcall(function()', 'end))'], ['drive(function()', 'end)']] as const);
		this.#line(start);
		this.#nested('int', () => {
			body();
			this.#line('out(calls)');
		});
		this.#line(end);
	}

	// Classes with small methods, some inherited, called in loops that change what's found where
	#classes(): void {
		const random = this.#random;
		const names = ['first', 'second', 'third', 'x'];
		const classes: string[] = [];
		const method = () => {
			const value = () => this.#expression(random.pick(['int', 'int', 'float', 'str']), 1);
			return random.pick([
				() => 'self.x = self.x + a return self.x',
				() => `if a == ${random.int(0, 3)} then return ${value()} end return a, self.x`,
				() => `self[${random.pick(['1', '\'y\'', 'a'])}] = a return self.y`,
				() => `return self:${random.pick(names)}(a - 1)`,
				() => `local r = self:${random.pick(names)}(a - 1, b) return r, b`,
				() => 'self.count = (self.count or 0) + 1 if b then return b end',
				() => `return b, ${value()}, a`,
				() => 'return (self.x or 1) * a + #{ self.y, a }',
				() => 'return a .. self.s',
			])();
		};
		for (let count = random.int(1, 3); count > 0; count--) {
			const name = this.#name('Class');
			const parent = classes.length > 0 && random.chance(0.6) ? random.pick(classes) : undefined;
			this.#line(`local ${name} = ${parent ? `setmetatable({}, ${parent})` : '{}'}`);
			this.#line(`${name}.__index = ${name}`);
			classes.push(name);
			for (const label of names.slice(0, 3)) {
				if (random.chance(0.7)) {
					// a method calling itself ends where the methods run out of 'a'
					this.#line(`function ${name}:${label}(a, b) ${this.#effect()}if a < 0 then return b end ${method()} end`);
				}
			}
		}
		const [objects, object, i] = [this.#name('objects'), this.#name('o'), this.#name('i')];
		this.#line(`local ${objects} = { ${Array.from({ length: random.int(1, 4) }, () => `setmetatable({ x = ${random.int(0, 9)}, s = 's' }, ${random.pick(classes)})`).join(', ')} }`);
		this.#run(() => {
			this.#line(`for ${i} = 1, ${random.int(3, 12)} do`);
			this.#block(() => {
				this.#declare('int', i, true);
				this.#line(`local ${object} = ${objects}[${random.pick(['1', `${i} % #${objects} + 1`])}]`);
				for (let count = random.int(1, 4); count > 0; count--) {
					const label = random.pick(names);
					const args = [`${i} % 4`, this.#expression('int', 1), '7'].slice(0, random.pick([1, 1, 2, 2, 3, 0])).join(', ');
					this.#line(random.pick([
						`out(${object}:${label}(${args}))`,
						`${object}:${label}(${args})`,
						`local r, q = ${object}:${label}(${args}) out(r, q)`,
						`${object}.x = (tonumber((${object}:${label}(${args}))) or 0) % 100`,
						`out(pcall(${object}.${label}, ${object}, ${args || '1'}))`,
					]));
					if (!random.chance(0.35)) {
						continue;
					}

					const changed = random.pick([object, ...classes]);
					this.#line(`if ${i} == ${random.int(1, 6)} then ${random.pick([
						`${changed}.${label} = function(self, a, b) ${this.#effect()}return ${this.#expression('int', 0)}, a end`,
						`${changed}.${label} = nil`,
						`rawset(${changed}, '${label}', function() return ${random.int(0, 99)} end)`,
						`setmetatable(${object}, ${random.pick([...classes, 'meta', '{ __index = function(_, k) return function() return k end end }'])})`,
						`${random.pick(classes)}.__index = ${random.pick(classes)}`,
						`for k = 1, 9 do ${changed}['k' .. k] = k end`,
						'watch()',
					])} end`);
				}
			});
			this.#line('end');
		});
	}

	// Functions that call one they're passed in a loop
	#higherOrder(): void {
		const random = this.#random;
		const name = this.#name('each');
		const step = () => random.pick([
			'total = total + (tonumber((fn(v, k))) or 1)',
			'made[#made + 1] = fn(v)',
			'if fn(v, k) then total = total + 1 end',
			'if fn(v, k) == total then return k, v end',
			'local a, b = fn(v) out(a, b)',
			'if k > 4 then break end fn(v)',
			'total = fn(total, v)',
		]);
		const loop = random.pick([
			() => `for k = 1, #list do local v = list[k] ${step()} end`,
			() => `for k, v in ipairs(list) do ${step()} end`,
			() => `for k, v in next, rawlen(list) > 0 and list or {} do ${step()} end`,
			() => `local k = 0 while k < #list do k = k + 1 local v = list[k] ${step()} end`,
			() => `for k, v in ipairs(list) do for n = 1, 2 do local was = total ${step()} if was == n then break end end end`,
		])();
		this.#line(`local function ${name}(list, fn, total) local made = {} total = total or 0 ${loop} return total, #made, made[1] end`);
		const callback = () => {
			const value = random.pick(['a', 'a * 2', 'a + calls', 'a > 3', 'a, b', 'kept', '(a or 0) + (b or 0)', 'a .. \'!\'', '{ a }', 'nil']);
			return random.pick([
				`function(a, b) ${this.#effect()}return ${value} end`,
				`function(a, b) ${this.#effect()}kept = a if b == 2 then return end return ${value} end`,
				`function(a) ${this.#effect()}kept = ${name}({ 1, 2 }, function(c) return c + kept end) return ${value} end`,
				...(random.chance(0.15) ? ['math.type', 'math.abs', 'object(1)', 'nil'] : []),
			]);
		};
		this.#run(() => {
			this.#line('local kept = 1');
			const shared = this.#name('shared');
			this.#line(`local ${shared} = ${callback()}`);
			for (let count = random.int(1, 3); count > 0; count--) {
				const list = random.pick([`{ ${Array.from({ length: random.int(0, 7) }, () => this.#literal(random.chance(0.1) ? random.pick(TYPES) : 'int')).join(', ')} }`, '{ 1, 2, nil, 4 }', 'object(1)']);
				const call = `${name}(${[list, random.pick([shared, callback(), callback(), `(calls % 2 == 0 and ${callback()} or ${callback()})`]), ...(random.chance(0.3) ? ['2'] : [])].join(', ')})`;
				this.#line(random.chance(0.5) ? `out(${call})` : `for ${this.#name('i')} = 1, 3 do local r, n = ${call} out(r, n, plain(kept)) end`);
			}
		});
	}

	program(): string {
		for (let i = this.#random.int(4, 9); i > 0; i--) {
			this.#random.pick([
				() => {
					this.#kernel();
				},
				() => {
					this.#function();
				},
				() => {
					this.#classes();
				},
				() => {
					this.#higherOrder();
				},
			])();
		}
		return `${PRELUDE}\n${this.#lines.join('\n')}\nreturn { run = function() return table.concat(log, '\\n') end }\n`;
	}
}

/** The program a seed makes: a module whose run() returns its log. */
export function luaProgram(seed: number): string {
	return new Generator(seed).program();
}
