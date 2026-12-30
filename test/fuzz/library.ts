// Random calls to Lua's standard library, for the parts of it that csrc/ and the patches to Lua replace: number
// formatting and parsing, patterns, sorting, concatenation, dates and packing.
import { Random } from './random.js';

const PRELUDE = String.raw`
local log = {}
local function show(v)
	local kind = math.type(v) or type(v)
	if kind == 'float' then
		if v ~= v then return 'nan' end
		-- its bits, so that formatting numbers isn't tested with itself
		return ('f%016x'):format(string.unpack('<i8', string.pack('<d', v)))
	elseif kind == 'string' then
		return '"' .. v:gsub('[^%w%p ]', function(c) return ('\\%02x'):format(c:byte()) end) .. '"'
	elseif kind == 'table' then
		local parts = {}
		for i = 1, #v do parts[i] = show(v[i]) end
		return '{' .. table.concat(parts, ',') .. '}'
	end
	return tostring(v)
end
local function out(...)
	local parts = table.pack(...)
	for i = 1, parts.n do parts[i] = show(parts[i]) end
	log[#log + 1] = table.concat(parts, ' ')
end
local function float(bits) return (string.unpack('<d', string.pack('<i8', bits))) end
local function all(iterate, ...)
	local results = {}
	for a, b in iterate(...) do
		results[#results + 1] = a
		if b ~= nil then results[#results + 1] = b end
		if #results > 60 then break end
	end
	return results
end
local function sorted(t, compare)
	table.sort(t, compare)
	return t
end
`;

const CLASSES = ['%a', '%d', '%l', '%s', '%u', '%w', '%x', '%p', '%c', '%g', '%A', '%D', '%S', '%W', '%P', '.', 'a', 'b', 'x', '1', ',', '%.', '%%', '%-', '[abc]', '[^abc]', '[a-z]', '[%w_]', '[^%s,]', '[%a-]', '[]]', '[^]]', '[a-]', '[1-3x]', String.raw`\0`, String.raw`\255`, String.raw`[\128-\255]`, '%z', '-', '[%', '[a', '%'];
const TEXT = ['a', 'b', 'c', 'x', 'ab', 'abc', '1', '23', ' ', ',', '.', '-', '=', '%', '(', ')', 'A', 'Z', '_', String.raw`\n`, String.raw`\t`, String.raw`\0`, String.raw`\255`, String.raw`\195\169`, 'aaa', 'xyz', '"', String.raw`\127`];
const PACKS = ['b', 'B', 'h', 'H', 'i3', 'I5', 'l', 'L', 'j', 'J', 'i16', 'f', 'd', 'n', 's1', 's2', 'z', 'x', '<', '>', '=', '!4', '!', 'c5', 'Xi4', ' '];
const DATES = ['%Y-%m-%d %H:%M:%S', '%a %A %b %B', '%c', '%x %X %p', '%j %U %W %w', '%y %C %g %G %V', '%D %F %T %R', '%e %I %M', '%n%t%%', '%h %u', '%s', '%Z %z', '%Ey %Od', '%Q', '%', '*t'];

class Generator {
	readonly #random: Random;

	constructor(seed: number) {
		this.#random = new Random(seed);
	}

	#integer(): string {
		const random = this.#random;
		return random.pick([
			() => String(random.int(-20, 200)),
			() => `0x${Array.from({ length: random.int(1, 16) }, () => random.int(0, 15).toString(16)).join('')}`,
			() => random.pick(['math.maxinteger', 'math.mininteger', '-1', '1 << 32', '(1 << 32) + 1', '-(1 << 32)', '(1 << 31)', '-(1 << 31) - 1']),
			() => `${random.chance(0.5) ? '-' : ''}${random.int(0, 999_999_999)}${random.int(0, 999_999_999)}`,
		])();
	}

	#float(): string {
		const random = this.#random;
		return random.pick([
			// any float there is
			() => `float(0x${Array.from({ length: 16 }, () => random.int(0, 15).toString(16)).join('')})`,
			() => `${random.int(-99999, 99999)}.${random.int(0, 99999)}`,
			() => `${random.int(-9, 9)}.${random.int(0, 999999)}e${random.int(-30, 30)}`,
			() => random.pick(['0.0', '-0.0', '1/0', '-1/0', '0/0', '5e-324', '2.2250738585072014e-308', '1.7976931348623157e308', '0.5', '1.5', '2.5', '1e15', '1e16', '1e17', '123456789012345.6', '9.995', '0.1']),
			() => `(${random.int(1, 9)} * 10.0 ^ ${random.int(-25, 25)})`,
		])();
	}

	#text(length = this.#random.int(0, 12)): string {
		return `'${Array.from({ length }, () => this.#random.pick(TEXT)).join('')}'`;
	}

	#pattern(): string {
		const random = this.#random;
		let open = 0;
		let captures = 0;
		let pattern = random.chance(0.15) ? '^' : '';
		for (let i = random.int(1, 5); i > 0; i--) {
			const choice = random.next();
			if (choice < 0.15) {
				pattern += random.chance(0.2) ? '()' : '(';
				open += pattern.endsWith(')') ? 0 : 1;
				captures++;
			} else if (choice < 0.2) {
				pattern += random.pick(['%b()', '%bxy', '%f[%w]', '%f[^%w]', '%f[%z]']);
			} else if (choice < 0.23 && captures > 0) {
				pattern += `%${random.int(1, captures)}`;
			} else {
				pattern += random.pick(CLASSES) + random.pick(['', '', '', '*', '+', '-', '?']);
			}
			if (!(open > 0 && random.chance(0.4))) {
				continue;
			}

			pattern += ')';
			open--;
		}
		if (random.chance(0.95)) {
			pattern += ')'.repeat(open);
		}
		return `'${pattern}${random.chance(0.12) ? '$' : ''}'`;
	}

	#numeral(): string {
		const random = this.#random;
		const digits = (count: number, base = 10) => Array.from({ length: count }, () => random.int(0, base - 1).toString(base)).join('');
		const sign = random.pick(['', '', '-', '+']);
		const body = random.pick([
			() => digits(random.int(1, 40)),
			() => `${digits(random.int(0, 25))}.${digits(random.int(0, 30))}`,
			() => `${digits(random.int(1, 20))}.${digits(random.int(0, 20))}e${random.pick(['', '-', '+'])}${random.int(0, 330)}`,
			() => `0x${digits(random.int(0, 20), 16)}`,
			() => `0x${digits(random.int(0, 18), 16)}.${digits(random.int(0, 18), 16)}p${random.pick(['', '-', '+'])}${random.int(0, 1100)}`,
			() => random.pick(['inf', 'nan', '1e', '0x', '.', '1..2', '1 2', '1_000', '0x1p', '1e+', '', ' ', '0b1', '1f', '2.2250738585072011e-308', '179769313486231580793728971405301e277', '4.9406564584124654e-324', '2.4703282292062327e-324', '9007199254740993', '9223372036854775807', '9223372036854775808']),
		])();
		return `'${random.pick(['', ' ', String.raw`\t`])}${sign}${body}${random.pick(['', '', String.raw`\n`, ' ', 'x'])}'`;
	}

	#format(): string {
		const random = this.#random;
		const flags = Array.from({ length: random.int(0, 2) }, () => random.pick(['-', '+', ' ', '#', '0'])).join('');
		const width = random.chance(0.5) ? String(random.int(1, 40)) : '';
		const precision = random.chance(0.6) ? `.${random.pick(['', String(random.int(0, 30)), String(random.int(0, 99))])}` : '';
		const conversion = random.pick([...'diouxXcsqeEfFgGaAp']);
		let argument = random.chance(0.8) ? this.#float() : this.#integer();
		if ('diouxXc'.includes(conversion)) {
			argument = conversion === 'c' ? String(random.int(0, 255)) : this.#integer();
		} else if ('sqp'.includes(conversion)) {
			// a pointer is an address, which differs from run to run, except for values that have none
			argument = conversion === 'p' ? this.#integer() : random.pick([this.#text(), this.#integer(), this.#float()]);
		}
		return `string.format('[%${flags}${width}${precision}${conversion}]', ${argument})`;
	}

	#list(kind: 'integer' | 'float' | 'text' | 'mixed'): string {
		const random = this.#random;
		const item = () => {
			switch (kind) {
				case 'integer': {
					return random.chance(0.8) ? String(random.int(-50, 50)) : this.#integer();
				}
				case 'float': {
					// NaN has no order, and -0.0 equals 0.0, so where they end up depends on the pivots Lua picks at random
					return this.#float().replace(/^(?:0\/0|-0\.0|float.*)$/, '7.5');
				}
				case 'text': {
					return this.#text(random.int(0, 4));
				}
				default: {
					return random.chance(0.5) ? String(random.int(-9, 9)) : `${random.int(-9, 9)}.5`;
				}
			}
		};
		const long = random.chance(0.15) ? 150 : 14;
		return `{ ${Array.from({ length: random.int(0, long) }, item).join(', ')} }`;
	}

	#pack(): string {
		const random = this.#random;
		const options = Array.from({ length: random.int(1, 5) }, () => random.pick(PACKS));
		const values = options.flatMap((option) => {
			if ('fdn'.includes(option)) {
				return [this.#float()];
			}
			if (/^[sz]/.test(option) || option === 'c5') {
				return [option === 'z' ? '\'zero\'' : this.#text(random.int(0, 3))];
			}
			return /^[bhljixBHLJI]/.test(option) && option !== 'x' ? [random.chance(0.8) ? String(random.int(0, 127)) : this.#integer()] : [];
		});
		const format = `'${options.join('')}'`;
		return random.pick([
			`string.pack(${[format, ...values].join(', ')})`,
			`string.unpack(${format}, string.pack(${[format, ...values].join(', ')}))`,
			`string.unpack(${format}, ${this.#text()}, ${random.pick(['1', '2', '-3', this.#integer()])})`,
			`string.packsize(${format})`,
		]);
	}

	#position(): string {
		return this.#random.chance(0.85) ? String(this.#random.int(-14, 14)) : this.#integer();
	}

	#date(): string {
		const random = this.#random;
		const time = random.pick([String(random.int(0, 2_000_000_000)), String(random.int(-90000, 90000) * 1_000_003), '0', '-1', '951782400', '4107542400', this.#integer()]);
		const field = (min: number, max: number) => String(random.chance(0.9) ? random.int(min, max) : random.int(-500, 500));
		return random.pick([
			`os.date('!${random.pick(DATES.slice(0, -1))}', ${time})`,
			`os.time({ year = ${random.int(1, 4000)}, month = ${field(1, 12)}, day = ${field(1, 31)}, hour = ${field(0, 23)}, min = ${field(0, 59)}, sec = ${field(0, 60)} })`,
			`os.time(os.date('!*t', ${time}))`,
			`os.date('!*t', ${time}).yday`,
			`os.difftime(${time}, ${random.int(0, 99999)})`,
		]);
	}

	#call(): string {
		const random = this.#random;
		const subject = () => this.#text(random.chance(0.1) ? 60 : undefined);
		return random.pick([
			() => this.#format(),
			() => this.#format(),
			() => `tostring(${this.#float()})`,
			() => `tostring(${this.#integer()})`,
			() => `${this.#float()} .. ${this.#text()} .. ${this.#integer()}`,
			() => `tonumber(${this.#numeral()})`,
			() => `tonumber(${this.#numeral()})`,
			() => `tonumber(${this.#text()}, ${random.int(2, 36)})`,
			() => `string.find(${subject()}, ${this.#pattern()}${random.chance(0.3) ? `, ${this.#position()}` : ''})`,
			() => `string.find(${subject()}, ${this.#text(random.int(0, 2))}, ${this.#position()}, true)`,
			() => `string.match(${subject()}, ${this.#pattern()}${random.chance(0.3) ? `, ${this.#position()}` : ''})`,
			() => `all(string.gmatch, ${subject()}, ${this.#pattern()}${random.chance(0.2) ? `, ${this.#position()}` : ''})`,
			() => `string.gsub(${subject()}, ${this.#pattern()}, ${random.pick(['\'<%0>\'', '\'%1\'', '\'%%\'', '\'\'', '\'%2%1\'', '\'%\'', '{ a = 1, b = \'B\', [\',\'] = false, x = \'\', [\' \'] = \'long replacement\' }', 'function(a, b) return b or (a ~= \'a\' and a) end', '7'])}${random.chance(0.3) ? `, ${random.int(-1, 4)}` : ''})`,
			() => `string.sub(${subject()}, ${this.#position()}, ${this.#position()})`,
			() => `string.byte(${subject()}, ${this.#position()}, ${this.#position()})`,
			() => `string.rep(${this.#text(random.int(0, 3))}, ${random.int(-1, 30)}, ${this.#text(random.int(0, 2))})`,
			() => `${this.#text()} ${random.pick(['<', '<=', '==', '>'])} ${this.#text()}`,
			() => `string.upper(${subject()}), string.lower(${subject()}), string.reverse(${subject()})`,
			() => `sorted(${this.#list(random.pick(['integer', 'float', 'text', 'mixed']))})`,
			() => `sorted(${this.#list('integer')}, function(a, b) return a > b end)`,
			() => `table.concat(${this.#list(random.pick(['integer', 'float', 'text', 'mixed']))}, ${this.#text(random.int(0, 2))}${random.chance(0.4) ? `, ${random.int(-1, 5)}${random.chance(0.6) ? `, ${random.int(-1, 9)}` : ''}` : ''})`,
			() => `table.move(${this.#list('integer')}, ${random.int(-2, 6)}, ${random.int(-2, 9)}, ${random.int(-2, 9)})`,
			() => `table.unpack(${this.#list('integer')}, ${random.int(-2, 4)}, ${random.int(-2, 9)})`,
			() => this.#pack(),
			() => this.#date(),
			() => `utf8.${random.pick(['len', 'codepoint'])}(${subject()}, ${this.#position()}, ${this.#position()}, ${random.pick(['true', 'false'])})`,
			() => `utf8.offset(${subject()}, ${random.int(-4, 4)}, ${this.#position()})`,
			() => `utf8.char(${random.int(0, 0x7F)}, ${random.int(0x80, 0x7F_FF)}, ${random.int(0x1_00_00, 0x7F_FF_FF_FF)})`,
			() => `all(utf8.codes, ${subject()}, true)`,
			() => `math.${random.pick(['floor', 'ceil', 'tointeger', 'abs', 'modf', 'type', 'sqrt'])}(${random.pick([this.#float(), this.#integer()])})`,
			// C doesn't say what the exponent of infinity or NaN is
			() => `math.frexp(${this.#integer()})`,
			() => `math.${random.pick(['fmod', 'max', 'min', 'ult', 'ldexp'])}(${random.pick([this.#float(), this.#integer()])}, ${random.pick([this.#float(), this.#integer()])})`,
			() => `${random.pick([this.#float(), this.#integer()])} ${random.pick(['//', '%', '/', '<', '==', '<=', '*', '-', '&', '>>'])} (${random.pick([this.#float(), this.#integer()])})`,
			// square roots are exact here, where C's pow can be one bit out
			() => `(${this.#float()}) ^ ${random.pick(['2', '3', '-1', '-0.5', '10'])}`,
			() => `load('return ' .. ${this.#numeral()})()`,
		])();
	}

	program(calls: number): string {
		const lines = Array.from({ length: calls }, (_, i) => `out(${i + 1}, pcall(function() return ${this.#call()} end))`);
		return `${PRELUDE}\n${lines.join('\n')}\nreturn { run = function() return table.concat(log, '\\n') end }\n`;
	}
}

/** The program a seed makes: a module whose run() returns its log. */
export function libraryProgram(seed: number, calls = 500): string {
	return new Generator(seed).program(calls);
}
