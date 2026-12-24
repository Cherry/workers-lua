-- Functions with loops, which the build compiles (src/aot/baseline.ts): run() traces what they compute, for the test
-- to compare with the interpreter's trace
local M = {}

local out = {}
local function emit(...)
	for i = 1, select('#', ...) do
		local x = select(i, ...)
		local kind = type(x)
		if kind == 'table' or kind == 'function' or kind == 'thread' or kind == 'userdata' then
			x = kind
		end
		out[#out + 1] = tostring(x)
	end
end

local CAT = setmetatable({}, {
	__concat = function(a, b)
		return 'cat(' .. type(a) .. ',' .. type(b) .. ')'
	end,
})
local VALUES = {
	1,
	-1,
	0,
	7,
	math.maxinteger,
	math.mininteger,
	0.5,
	-0.0,
	2.0,
	1e308,
	1 / 0,
	0 / 0,
	'10',
	'0x10',
	' 3 ',
	'abc',
	true,
	false,
	CAT,
	{},
	2 ^ 53,
	1.5,
	'2.5',
}
local COUNT = 23

function M.arith()
	for i = 1, COUNT do
		for j = 1, COUNT do
			local a, b = VALUES[i], VALUES[j]
			emit(pcall(function()
				return a + b
			end))
			emit(pcall(function()
				return a - b
			end))
			emit(pcall(function()
				return a * b
			end))
			emit(pcall(function()
				return a / b
			end))
			emit(pcall(function()
				return a // b
			end))
			emit(pcall(function()
				return a % b
			end))
			emit(pcall(function()
				return a ^ b
			end))
			emit(pcall(function()
				return a & b
			end))
			emit(pcall(function()
				return a | b
			end))
			emit(pcall(function()
				return a ~ b
			end))
			emit(pcall(function()
				return a << b
			end))
			emit(pcall(function()
				return a >> b
			end))
			emit(pcall(function()
				return a .. b
			end))
			emit(a == b, a ~= b)
			emit(pcall(function()
				return a < b
			end))
			emit(pcall(function()
				return a <= b
			end))
		end
	end
end

function M.constants()
	for i = 1, COUNT do
		local a = VALUES[i]
		emit(pcall(function()
			return a + 1, a - 3, a * 2, a // 2, a % 3, a / 4, a ^ 2
		end))
		emit(pcall(function()
			return a & 7, a | 8, a ~ 1, a << 2, a >> 1, 1 << a, 2 >> a
		end))
		emit(pcall(function()
			return -a
		end))
		emit(pcall(function()
			return ~a
		end))
		emit(pcall(function()
			return #a
		end))
		emit(not a, a == 1, a == 1.0, a == '10', a == nil, a == true, a == 0.5)
		emit(pcall(function()
			return a < 3, a <= 3, a > 3, a >= 3, a > 2.5
		end))
		local b = a or 'default'
		local c = a and 'yes'
		emit(b, c)
	end
end

function M.tables()
	local t = { 1, 2, 3 }
	for i = 1, 12 do
		t[i] = i * 10
		t['k' .. i] = i
		t[i + 0.5] = i
		emit(t[i], t['k' .. i], t[i + 0.5], #t)
	end
	for i = -1, 14 do
		emit(t[i], rawget(t, i))
	end
	local proto = { inherited = 'yes', 5, 6, 7 }
	local child = setmetatable({}, { __index = setmetatable({}, { __index = proto }) })
	local calls = 0
	local fn = setmetatable({}, {
		__index = function(_, k)
			calls = calls + 1
			return 'f' .. tostring(k)
		end,
	})
	local sink = {}
	local guarded = setmetatable({}, {
		__newindex = function(tt, k, v)
			rawset(tt, k, 'n' .. tostring(v))
		end,
	})
	local proxied = setmetatable({}, { __newindex = sink })
	for i = 1, 6 do
		emit(child.inherited, child[i], child.missing, fn.x, fn[i], calls)
		guarded[i] = i
		guarded.name = i
		proxied[i] = i
		proxied.name = i
		emit(guarded[i], guarded.name, rawget(proxied, i), sink[i], sink.name)
	end
	emit(pcall(function()
		for i = 1, 2 do
			t[nil] = 1
		end
	end))
	emit(pcall(function()
		for i = 1, 2 do
			t[0 / 0] = 1
		end
	end))
	emit(pcall(function()
		for i = 1, 2 do
			local u = nil
			emit(u[1])
		end
	end))
	emit(pcall(function()
		for i = 1, 2 do
			local u = 5
			u.x = 1
		end
	end))
	emit(pcall(function()
		for i = 1, 2 do
			local u = 5
			emit(u.x)
		end
	end))
end

function M.fields()
	local points = {}
	for i = 1, 50 do
		points[i] = { x = i, y = -i, vx = 1, vy = 2 }
	end
	for _ = 1, 3 do
		for _, p in ipairs(points) do
			p.x = p.x + p.vx
			p.y = p.y + p.vy
			if p.y > 0 then
				p.vy = -p.vy
			end
			p.extra = p.x
		end
	end
	emit(points[1].x, points[1].y, points[50].extra)
	local Base = { kind = 'base' }
	Base.__index = Base
	function Base:add(n)
		self.total = (self.total or 0) + n
		return self
	end
	local o = setmetatable({}, Base)
	for i = 1, 10 do
		o:add(i)
		emit(o.total, o.kind)
	end
	local s = 'Hello'
	for i = 1, 6 do
		emit(s:sub(i, i), s:byte(i), s:upper(), ('%d'):format(i), s.len)
	end
	emit(pcall(function()
		for _ = 1, 2 do
			local n = 5
			emit(n:foo())
		end
	end))
end

function M.strings()
	local parts = {}
	for i = 0, 999 do
		parts[#parts + 1] = 'item-' .. i
	end
	emit(#table.concat(parts, ','), parts[1000])
	local s = ''
	for i = 1, 30 do
		s = s .. i .. (i % 2 == 0 and 'x' or 1.5)
	end
	emit(s, #s)
	for i = 1, 4 do
		emit(pcall(function()
			return 'a' .. i .. CAT
		end))
		emit(pcall(function()
			return 'a' .. {}
		end))
	end
	local cmp = { 'a', 'b', 'ab', '', 'a\0b', string.rep('y', 50), string.rep('y', 50) .. 'z' }
	for i = 1, #cmp do
		for j = 1, #cmp do
			emit(cmp[i] < cmp[j], cmp[i] <= cmp[j], cmp[i] == cmp[j])
		end
	end
	local mt = {
		__eq = function(a, b)
			return a.v == b.v
		end,
		__lt = function(a, b)
			return a.v < b.v
		end,
		__le = function(a, b)
			return a.v <= b.v
		end,
	}
	local xs = {}
	for i = 1, 4 do
		xs[i] = setmetatable({ v = i % 2 }, mt)
	end
	for i = 1, 4 do
		for j = 1, 4 do
			emit(xs[i] == xs[j], xs[i] < xs[j], xs[i] <= xs[j])
		end
	end
	local sized = setmetatable({}, {
		__len = function()
			return 42
		end,
	})
	for i = 1, 3 do
		emit(#sized, #('abc'):rep(i))
	end
end

function M.loops()
	local specs = {
		{ 1, 3 },
		{ 3, 1, -1 },
		{ 1.0, 2 },
		{ 1, 2, 0.5 },
		{ 0.1, 0.35, 0.1 },
		{ math.maxinteger - 2, math.maxinteger },
		{ math.mininteger, math.mininteger + 2 },
		{ 1, 0 },
		{ 1, 1 / 0, 2 ^ 60 },
		{ 5, 1, -2 },
	}
	for _, spec in ipairs(specs) do
		local count, last = 0, nil
		for x = spec[1], spec[2], spec[3] or 1 do
			count = count + 1
			last = x
			if count > 20 then
				break
			end
		end
		emit(count, last)
	end
	emit(pcall(function()
		for _ = 1, 10, 0 do
		end
	end))
	emit(pcall(function()
		for _ = 'a', 2 do
		end
	end))
	local i, seen = 0, {}
	::top::
	i = i + 1
	if i % 3 == 0 then
		goto top
	end
	seen[#seen + 1] = i
	if i < 20 then
		goto top
	end
	emit(table.concat(seen, ','))
	local n = 0
	repeat
		n = n + 2
	until n > 15
	while true do
		n = n - 3
		if n < 0 then
			break
		end
	end
	emit(n)
	local x, steps = 27, 0
	while x ~= 1 do
		if x % 2 == 0 then
			x = x // 2
		else
			x = 3 * x + 1
		end
		steps = steps + 1
	end
	emit(steps)
	local hash = { a = 1, b = 2, c = 3, 10, 20 }
	local sum = 0
	for _, v in pairs(hash) do
		sum = sum + v
	end
	for k, v in next, hash do
		if k == 'a' then
			sum = sum + v
		end
	end
	emit(sum)
end

function M.calls()
	local function multi(k)
		return k, k * 2, k * 3
	end
	local function va(...)
		return select('#', ...), ...
	end
	local callable = setmetatable({}, {
		__call = function(_, a, b)
			return (a or 0) + (b or 0)
		end,
	})
	local acc = {}
	for i = 1, 8 do
		acc[#acc + 1] = math.max(i, 4)
		acc[#acc + 1] = select('#', multi(i))
		acc[#acc + 1] = math.max(multi(i))
		acc[#acc + 1] = callable(i, i)
		acc[#acc + 1] = va(i, nil, i)
		acc[#acc + 1] = string.format('%d-%s', i, i)
	end
	emit(table.concat(acc, ' '))
	local function rec(k)
		if k == 0 then
			return 0
		end
		local s = 0
		for j = 1, 2 do
			s = s + rec(k - 1) + j
		end
		return s
	end
	emit(rec(6))
	local function tail(k, total)
		if k == 0 then
			return total
		end
		return tail(k - 1, total + k)
	end
	for j = 1, 3 do
		emit(tail(100 * j, 0))
	end
	local fs = {}
	local total = 0
	for j = 1, 6 do
		local k = j * 2
		fs[j] = function()
			total = total + k
			return k + j
		end
	end
	for j = 1, #fs do
		emit(fs[j](), total)
	end
	local function bad(j)
		if j == 4 then
			error({ code = j })
		end
		return j
	end
	local got = {}
	local ok, e = pcall(function()
		for j = 1, 6 do
			got[#got + 1] = bad(j)
		end
	end)
	emit(ok, type(e) == 'table' and e.code or e, #got)
	emit(pcall(function()
		for j = 1, 3 do
			local f = j == 2 and 5 or print
			f()
		end
	end))
	emit(select(
		2,
		xpcall(function()
			for j = 1, 3 do
				local _ = ({})[j].y
			end
		end, function(m)
			return 'handled: ' .. tostring(m)
		end)
	))
end

function M.coroutines()
	local function step(x)
		coroutine.yield(x)
		return x * 2
	end
	local co = coroutine.wrap(function()
		local s = 0
		for i = 1, 4 do
			s = s + step(i)
			local t = setmetatable({}, {
				__index = function(_, k)
					return coroutine.yield('idx ' .. k)
				end,
			})
			s = s + (t.v or 0) + coroutine.yield(s)
		end
		return 'done ' .. s
	end)
	for i = 1, 20 do
		local ok, v = pcall(co, i)
		emit(ok, v)
		if not ok then
			break
		end
	end
	local gen = coroutine.wrap(function()
		for _, v in ipairs({ 'a', 'b', 'c' }) do
			coroutine.yield(v)
		end
	end)
	emit(gen(), gen(), gen())
end

function M.gc()
	local keep = {}
	for i = 1, 3000 do
		keep[i % 50 + 1] = {
			i,
			's' .. i,
			function()
				return i
			end,
		}
		local _ = ('x'):rep(i % 30) .. i
		if i % 997 == 0 then
			collectgarbage('step')
		end
	end
	emit(#keep, keep[1][2], keep[1][3]())
	local weak = setmetatable({}, { __mode = 'v' })
	for i = 1, 100 do
		weak[i] = { i }
	end
	collectgarbage()
	local n = 0
	for _ in pairs(weak) do
		n = n + 1
	end
	emit(n <= 100)
end

local fields
function fields(t)
	local list = {}
	for k, v in pairs(t) do
		list[#list + 1] = tostring(k) .. '=' .. (type(v) == 'table' and fields(v) or tostring(v))
	end
	table.sort(list)
	return #t .. ' ' .. table.concat(list, ',')
end

local function several(n)
	return table.unpack({ 'p', 'q', 'r' }, 1, n)
end

local function collect(v)
	collectgarbage()
	return v
end

-- each constructor runs several times, as the second time lays its fields out for later ones
function M.constructors()
	for i = 1, 4 do
		local maybe
		if i % 2 == 0 then
			maybe = i
		end
		emit(fields({ x = i, y = maybe, z = maybe }))
		emit(fields({ a = i, b = i, c = i, d = i, e = i, f = i, g = i, h = i, i = i }))
		emit(fields({ x = i, [i] = i, ['k' .. i] = i, x2 = maybe }))
		emit(fields({ x = 1, x = i, x = maybe }))
		emit(fields({ i, i, n = i, several(i % 4) }))
		emit(fields({ several(i - 1) }), fields({ several(i - 1), several(i - 1) }))
		emit(fields({ x = collect(i), y = collect(maybe), z = collect(i), w = { x = collect(i) } }))
		-- fields that come later, where the constructor's register holds other tables
		local later = { p = i }
		later.q, later.r, later.s = i, maybe, i
		emit(fields(later))
		local other = { p = maybe }
		other.t = i
		other.p = nil
		other.p = i
		emit(fields(other))
	end
	-- a metamethod set after a lookup found none, in a key the constructor left without a value
	for i = 1, 4 do
		local none
		local meta = { __index = none, __newindex = none, __eq = none, __len = none }
		local t, same = setmetatable({}, meta), setmetatable({}, meta)
		emit(t.x, t == same, #t)
		t.x = i
		meta.__index = function(_, k)
			return k .. i
		end
		meta.__newindex = function(self, k, v)
			rawset(self, k .. '!', v)
		end
		meta.__eq = function()
			return true
		end
		emit(t.x, t.y, t == same, t ~= same)
		t.y = i
		emit(fields(t))
		-- a node without a value in a table whose metatable has __newindex
		local target = setmetatable({ v = none, w = i }, meta)
		target.v = i
		emit(fields(target))
	end
end

function M.equality()
	local a, b, short, long = {}, {}, 'ab', ('x'):rep(100)
	local values = { a, b, short, 'a' .. 'b', long, ('x'):rep(100), print, emit, 1, 1.0, 0 / 0, true, false, coroutine.running() }
	for _, x in ipairs(values) do
		local row = {}
		for i, y in ipairs(values) do
			row[i] = x == y and 1 or 0
		end
		emit(table.concat(row))
	end
end

-- coroutines that go on at the end of each kind of loop
function M.resumes()
	local yield = coroutine.yield
	local bodies = {
		function()
			for i = 3, 1, -1 do
				yield(i)
			end
		end,
		function()
			for i = 1, 2, 0.5 do
				yield(i)
			end
		end,
		function()
			for i = math.maxinteger - 1, math.maxinteger do
				yield(i)
			end
		end,
		function()
			local i = 0
			while i < 3 do
				i = i + 1
				yield(i)
			end
			return 'end'
		end,
		function()
			local i = 0
			repeat
				i = i + 1
				yield(i)
			until i == 3
			for j = 1, 3 do
				for k = 1, 2 do
					yield(j * k)
				end
			end
			return several(3)
		end,
		function()
			for i = 1, 3 do
				if i == 3 then
					error('at ' .. i)
				end
				yield(yield(i))
			end
		end,
		function()
			local function inner(n)
				for i = 1, n do
					yield(n * 10 + i)
				end
				return n
			end
			local sum = 0
			for i = 1, 3 do
				sum = sum + inner(i)
			end
			for i = 1, 2 do
				local ok, e = pcall(function()
					for j = 1, 2 do
						yield(i + j)
					end
					error({})
				end)
				yield(ok, type(e))
			end
			return sum
		end,
	}
	for n, body in ipairs(bodies) do
		local co = coroutine.create(body)
		repeat
			local results = table.pack(coroutine.resume(co, n))
			emit(table.unpack(results, 1, results.n))
		until coroutine.status(co) == 'dead'
	end
end

function M.run()
	out = {}
	for _, name in ipairs({
		'arith',
		'constants',
		'tables',
		'fields',
		'strings',
		'loops',
		'calls',
		'coroutines',
		'resumes',
		'constructors',
		'equality',
		'gc',
	}) do
		emit('#' .. name)
		local ok, e = pcall(M[name])
		if not ok then
			emit('E: ' .. tostring(e))
		end
	end
	return table.concat(out, '\n')
end

return M
