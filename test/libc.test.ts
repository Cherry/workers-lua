import {
	afterEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { run } from './helpers.js';

// Lua's output for these is wasi-libc's, which csrc/ replaces in part: these expectations are what wasi-libc gave
const lines = (body: string): Promise<string> => run(String.raw`
	local out = {}
	local function add(...)
		local t = table.pack(...)
		for i = 1, t.n do t[i] = tostring(t[i]) end
		out[#out + 1] = table.concat(t, ' ', 1, t.n)
	end
	${body}
	return table.concat(out, '\n')`);

afterEach(() => {
	vi.restoreAllMocks();
});

describe('number formatting', () => {
	it('converts floats to the shortest of %.15g and %.17g that reads back the same', async () => {
		expect(await lines('add(0.1, 1/3, -0.0, 1e100, 2^63, 1/0, -1/0, 3.0, 1e15, 1e16, 2^-1074, 0.1 + 0.2)')).toBe(
			'0.1 0.33333333333333331 -0.0 1e+100 9.2233720368547758e+18 inf -inf 3.0 1e+15 1e+16 4.94065645841247e-324 '
			+ '0.30000000000000004',
		);
	});

	it('formats floats with string.format', async () => {
		expect(await lines(`
			add(string.format('%.17g|%5.2f|%-8.3e|%+.0f|%#.3g|%g|%G', 0.1, 3.14159, 12345.678, 2.5, 1.0, 1e-5, 1e20))
			add(string.format('%a|%A|%.3a|%q|%q|%q', 1.0, -0.375, 1/3, 0.1, 1/0, 2^63))
			add(string.format('%.99f', 1/3):sub(1, 40), #string.format('%.99f', 1e300), string.format('%99.20e', -2^-1074):match('%S+'))`)).toBe([
			'0.10000000000000001| 3.14|1.235e+04|+2|1.00|1e-05|1E+20',
			'0x1p+0|-0X1.8P-2|0x1.555p-2|0x1.999999999999ap-4|1e9999|0x1p+63',
			'0.33333333333333331482961625624739099293 401 -4.94065645841246544177e-324',
		].join('\n'));
	});

	it('rounds a float\'s exact value half to even, padded and signed', async () => {
		expect(await lines(`
			add(string.format('%.0f|%.0f|%.0f|%.1f|%.2f|%.2f|%.2f|%.f', 0.5, 1.5, 2.5, 0.25, 1.005, 0.125, 9.995, 99.5))
			add(string.format('%6.2f|%06.2f|%06.2f|%f|%.2f|%.2f', -1.5, -1.5, 1/0, -0.0, -0.001, 2^-1074))
			add(string.format('%.2f|%.9f|%.0f|%.2f', 2^53, 2^53 - 1, 2^63, 1e22))`)).toBe([
			'0|2|2|0.2|1.00|0.12|9.99|100',
			' -1.50|-01.50|   inf|-0.000000|-0.00|0.00',
			'9007199254740992.00|9007199254740991.000000000|9223372036854775808|10000000000000000000000.00',
		].join('\n'));
	});

	it('pads integers with zeros after the sign, at the limits too', async () => {
		expect(await lines(`
			add(string.format('%02d:%02d|%05d|%3d|%1d', 7, 12, -42, 12345, 0))
			add(string.format('%d|%d|%x|%020X', math.mininteger, math.maxinteger, -1, math.mininteger))`)).toBe([
			'07:12|-0042|12345|0',
			'-9223372036854775808|9223372036854775807|ffffffffffffffff|00008000000000000000',
		].join('\n'));
	});

	it('formats integers, characters, strings and pointers with string.format', async () => {
		expect(await lines(`
			add(string.format('%5d|%-5d|%05d|%+d|% d|%x|%X|%#o|%c|%.3s|%10.2s|%i|%u', 42, 42, 42, 42, 42, 255, 255, 8, 65, 'abcdef', 'xyz', -7, 7))
			add(string.format('%p|%10p|%-6p|', nil, nil, nil))
			add(string.format('%p', {}):match('^0x%x+$') ~= nil, tostring(io.stdout):match('^file %(0x[1-9a-f]%x*%)$') ~= nil)`)).toBe([
			'   42|42   |00042|+42| 42|ff|FF|010|A|abc|        xy|-7|7',
			'(null)|    (null)|(null)|',
			'true true',
		].join('\n'));
	});

	it('reads numerals as Lua does, through strtod for floats', async () => {
		expect(await lines(`
			add(tonumber('0x1p4'), tonumber('1e400'), tonumber(' 10 '), tonumber('0x10'), tonumber('1e'), tonumber('.5'), tonumber('5.'))
			add(tonumber('0x.8p1'), tonumber('inf'), tonumber('nan'), tonumber('1e-400'), tonumber('1' .. string.rep('0', 30)))
			add(string.format('%.17g', tonumber('2.2250738585072011e-308')), string.format('%.17g', tonumber('9007199254740993.0')))`)).toBe([
			'16.0 inf 10 16 nil 0.5 5.0',
			'1.0 nil nil 0.0 1e+30',
			'2.2250738585072009e-308 9007199254740992',
		].join('\n'));
	});
});

describe('os and io', () => {
	it('formats dates in UTC with every C99 strftime conversion', async () => {
		expect(await lines(`
			add(os.date('!%Y-%m-%d %H:%M:%S', 0), os.date('!%c', 86400 * 365), os.date('%z %Z', 0))
			add(os.date('!%A %a %B %b %j %U %W %V %G %g %u %w %y %C %e %D %F %R %T %r %p %I %h %x %X %%', 1000000000))
			local t = os.date('*t', 0)
			add(t.year, t.month, t.day, t.hour, t.yday, t.wday, t.isdst)
			add(os.time({ year = 2000, month = 1, day = 1, hour = 0 }), os.time({ year = 2000, month = 13, day = 32, hour = 0 }))`)).toBe([
			'1970-01-01 00:00:00 Fri Jan  1 00:00:00 1971 +0000 UTC',
			'Sunday Sun September Sep 252 36 36 36 2001 01 7 0 01 20  9 09/09/01 2001-09-09 01:46 01:46:40 01:46:40 AM AM 01 Sep '
			+ '09/09/01 01:46:40 %',
			'1970 1 1 0 1 5 false',
			'946684800 980985600',
		].join('\n'));
	});

	it('keeps locale names as musl does, with no effect on formatting', async () => {
		expect(await lines(`
			add(os.setlocale(), os.setlocale('C.UTF-8'), os.setlocale(nil, 'numeric'), os.setlocale('', 'ctype'))
			add(os.setlocale('POSIX', 'all'), os.setlocale('fr_FR'), os.setlocale(), string.format('%.1f', 0.5))`)).toBe([
			'C C.UTF-8;C;C;C;C;C C C.UTF-8',
			'C fr_FR fr_FR 0.5',
		].join('\n'));
	});

	it('has no files, environment or input, and cannot seek the standard streams', async () => {
		expect(await lines(`
			add(io.open('x.txt'))
			add(io.stdout:seek())
			add(os.remove('x'))
			add(io.read('l'), io.read('a') == '', os.getenv('HOME'))
			add(loadfile('missing.lua'))`)).toBe([
			'nil x.txt: No such file or directory 44',
			'nil Invalid seek 70',
			'nil x: No such file or directory 44',
			'nil true nil',
			'nil cannot open missing.lua: No such file or directory',
		].join('\n'));
	});

	it('prints whole lines to the console, flushing stdout as wasi-libc buffers it', async () => {
		const output: string[] = [];
		vi.spyOn(console, 'log').mockImplementation((line: string) => {
			output.push(`out ${line}`);
		});
		vi.spyOn(console, 'error').mockImplementation((line: string) => {
			output.push(`err ${line}`);
		});
		await run(String.raw`
			print('a', 1, 2.5)
			io.write('partial ')
			io.stderr:write('e1\n')
			io.write('line\n')
			io.stdout:setvbuf('full')
			io.write('held\n')
			io.stderr:write('e2\n')
			io.stdout:flush()
			return ''`);
		expect(output).toEqual(['out a\t1\t2.5', 'err e1', 'out partial line', 'err e2', 'out held']);
	});
});

describe('math', () => {
	it('gives exact remainders and the libm results Lua had', async () => {
		expect(await lines(`
			add(math.sin(0), math.sin(-0.0), math.cos(0), math.atan(1, 1) * 4, math.tan(0.5))
			add(math.fmod(-6, 4), math.fmod(-6.5, 4), -7 // 2, -7 % 3, 7.5 % -2)
			add(math.log(8, 2), math.log(1/3, 3), math.log(100, 10), math.exp(1), 2^0.5, 10^-2)
			-- a NaN's sign shows in tostring(), and NaNs from the host's Math have the sign of the CPU's own
			local nan = tostring(0/0)
			add(tostring(math.sin(1/0)) == nan, tostring(math.asin(2)) == nan, tostring(math.fmod(7, -0.0)) == nan)
			add(tostring(math.sin(-(0/0))) == tostring(-(0/0)), tostring(math.atan(0/0, 1)) == nan)`)).toBe([
			'0.0 -0.0 1.0 3.1415926535897931 0.54630248984379048',
			'-2 -2.5 -4 2 -0.5',
			'3.0 -1.0 2.0 2.7182818284590451 1.4142135623730951 0.01',
			'true true true',
			'true true',
		].join('\n'));
	});
});

describe('memory', () => {
	it('keeps the contents of many blocks of every size through growth, shrinking and collection', async () => {
		expect(await run(`
			local keep, kept = {}, 0
			for i = 1, 20000 do
				local n = (i * 7919) % 9000
				local s = string.rep(string.char(65 + i % 26), n)
				if i % 3 == 0 then keep[i] = s end
			end
			collectgarbage()
			for i, s in pairs(keep) do
				local n = (i * 7919) % 9000
				if #s == n and (n == 0 or (s:byte(1) == 65 + i % 26 and s:byte(n) == 65 + i % 26)) then kept = kept + 1 end
			end
			local list = {}
			for i = 1, 300000 do list[i] = i end
			for i = 300000, 1001, -1 do list[i] = nil end
			collectgarbage()
			local sum = 0
			for i = 1, #list do sum = sum + list[i] end
			local big = string.rep('ab', 3000000)
			return kept .. ' ' .. sum .. ' ' .. #big .. ' ' .. big:sub(-3)`)).toBe('6666 500500 6000000 bab');
	});

	it('reuses the memory of freed large blocks, allocating more in all than wasm\'s 4 GiB', async () => {
		expect(await run(`
			local chunk = ('x'):rep(1 << 20)
			local total = 0
			for _ = 1, 20 do
				total = total + #chunk:rep(256)
				collectgarbage()
			end
			return tostring(total)`)).toBe('5368709120');
	});
});

// csrc/pattern.h replaces lstrlib.c's own matching of characters
describe('patterns', () => {
	it('match each class, its complement and sets of them as ctype has them for ASCII', async () => {
		// the bytes from each first to each last, for a, c, d, g, l, p, s, u, w and x
		const classes = [
			[[65, 90], [97, 122]],
			[[0, 31], [127, 127]],
			[[48, 57]],
			[[33, 126]],
			[[97, 122]],
			[[33, 47], [58, 64], [91, 96], [123, 126]],
			[[9, 13], [32, 32]],
			[[65, 90]],
			[[48, 57], [65, 90], [97, 122]],
			[[48, 57], [65, 70], [97, 102]],
		];
		const expected = classes.flatMap((ranges) => {
			const matching: number[] = [];
			const others: number[] = [];
			for (let byte = 0; byte < 256; byte++) {
				const matches = ranges.some(([first = 0, last = 0]) => byte >= first && byte <= last);
				(matches ? matching : others).push(byte);
			}
			return [matching, others, matching, others, matching].map(bytes => bytes.join(' '));
		});
		expect(await lines(`
			local function matching(pattern)
				local found = {}
				for byte = 0, 255 do
					if string.char(byte):find(pattern) then found[#found + 1] = byte end
				end
				add(table.concat(found, ' '))
			end
			for class in ('acdglpsuwx'):gmatch('.') do
				matching('%' .. class)
				matching('%' .. class:upper())
				matching('[%' .. class .. ']')
				matching('[^%' .. class .. ']')
				matching('[^%' .. class:upper() .. ']')
			end`)).toBe(expected.join('\n'));
	});

	it('substitutes binary sets, counting false and missing entries towards the limit', async () => {
		expect(await lines(String.raw`
			local map = { a = '', b = false, c = 'C', d = 'D', ['\0'] = 'nul', ['\255'] = 'ff' }
			add(('abcxdabc'):gsub('[a-dx]', map, 4))
			add(('abcxdabc'):gsub('[a-dx]', map, 0))
			add(('\0\255a'):gsub('[^a]', map))
			add(('aaa'):gsub('[a]', map))
			add(('abc'):gsub('[b]', map))
			add(('ab'):rep(1000):gsub('[ab]', { a = ('x'):rep(80), b = '' }) == ('x'):rep(80000))
			add(('aba'):gsub('^[ab]', map))
			add(('aba'):gsub('[ab]+', { aba = 'word' }))
			add(('aba'):gsub('[ab]', { a = 12 }))
			add(('aba'):gsub('[ab]', setmetatable({}, { __index = function(_, key) return key:upper() end })))
			add(pcall(string.gsub, 'ab', '[ab]', { b = true }))`)).toBe([
			'bCxdabc 4',
			'abcxdabc 0',
			'nulffa 2',
			' 3',
			'abc 1',
			'true',
			'ba 1',
			'word 1',
			'12b12 3',
			'ABA 3',
			'false invalid replacement value (a boolean)',
		].join('\n'));
	});

	it('iterates greedy captures with separators, backtracking and nested captures', async () => {
		expect(await lines(String.raw`
			for a, b, c in ('a=1:x b=02:y'):gmatch('(%a+)=(%d+):([^ ]+)') do add(a, b, c) end
			for a, b in ('aaa aaaa'):gmatch('(a+)(a+)') do add(a, b) end
			for a, b in ('red=42;blue=33'):gmatch('((%a+)=%d+)') do add(a, b) end
			for a, b in ('aa\0bb'):gmatch('(%a+)%z(%a+)') do add(a, b) end
			for a, b in ('aaa=7'):gmatch('(%a+)=(%d+)$') do add(a, b) end
			add(pcall(string.gmatch('a=', '(%a+)=([x')))`)).toBe([
			'a 1 x',
			'b 02 y',
			'aa a',
			'aaa a',
			'red=42 red',
			'blue=33 blue',
			'aa bb',
			'aaa 7',
			'false malformed pattern (missing \']\')',
		].join('\n'));
	});

	it('read sets, and repeat and skip to items, as stock Lua does', async () => {
		expect(await lines(`
			add(('a-]^%z'):gsub('[]%-]', '.'), ('a^b'):find('[b^]'), ('x-y'):match('[a-]'), ('m]'):match('[^]]'))
			add(('key = value ; other=1'):match('^(%w+)%s*=%s*(%w+)'), ('aaab'):match('a-b'), ('aaa'):match('^(a*)(a+)(a?)$'))
			add(('THE (quick) fox'):find('%((%a+)%)'), ('hello world'):gsub('o', { o = '0' }), ('abc'):gsub('', '-'), ('abc'):gsub('%w', '%0%0', 2))
			add(('THE (quick) fox'):gsub('%f[%a]%a+', string.lower), ('f(a(b)c)d'):match('%b()'), ('x'):rep(600):find('[yz]'))
			add(('x'):rep(600, ',') :gsub('[,]', ';') == ('x'):rep(600, ';'), (' 1, 2,3 '):gsub('%s*(%d)%s*', '<%1>'))
			add(pcall(string.find, 'a', '[a'))
			add(pcall(string.find, 'a', '%'))
			add(pcall(string.match, 'a', '(a'))`)).toBe([
			'a..^%z 2 - m',
			'key aaab aa a ',
			'5 hell0 w0rld -a-b-c- aabbc 2',
			'the (quick) fox (a(b)c) nil',
			'true <1>,<2>,<3> 3',
			'false malformed pattern (missing \']\')',
			'false malformed pattern (ends with \'%\')',
			'false unfinished capture',
		].join('\n'));
	});

	it('gives x ^ 0.5 what pow does at its edges', async () => {
		expect(await lines('for _, x in ipairs({ -0.0, 0.0, -1/0, 1/0, 2.25 }) do add(1 / (x ^ 0.5)) end')).toBe('inf\ninf\n0.0\n0.0\n0.66666666666666663');
	});
});

describe('constructors', () => {
	it('give tables their own fields when a new function takes a freed one\'s memory', async () => {
		// csrc/constructor.h keeps a constructor's fields by its address
		expect(await lines(`
			local wrong = 0
			for i = 1, 2000 do
				-- padded, for every function's code to be as long and so go where another's was
				local fields, padding = {}, (' other = i'):rep(15 - i % 16)
				for j = 1, i % 16 + 1 do fields[j] = 'k' .. (i + j) % 40 .. ' = i' end
				local make = load('local t, other for i = 1, 3 do t = {' .. table.concat(fields, ',') .. '}' .. padding .. ' end return t')
				local count = 0
				for _, v in pairs(make()) do count = count + v end
				if count ~= 3 * #fields then wrong = wrong + 1 end
				make = nil
				if i % 10 == 0 then collectgarbage() end
			end
			add(wrong)`)).toBe('0');
	});
});
