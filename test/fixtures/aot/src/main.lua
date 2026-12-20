-- Numeric functions the build compiles to kernels, and a driver that calls them with all kinds of arguments. The
-- test runs the driver with and without kernels, and expects the same output.

local function add(a, b)
	return a + b
end
local function sub(a, b)
	return a - b
end
local function mul(a, b)
	return a * b
end
local function div(a, b)
	return a / b
end
local function mod(a, b)
	return a % b
end
local function idiv(a, b)
	return a // b
end
local function pow(a, b)
	return a ^ b
end
local function band(a, b)
	return a & b
end
local function bor(a, b)
	return a | b
end
local function bxor(a, b)
	return a ~ b
end
local function shl(a, b)
	return a << b
end
local function shr(a, b)
	return a >> b
end
local function lt(a, b)
	return a < b
end
local function le(a, b)
	return a <= b
end
local function gt(a, b)
	return a > b
end
local function ge(a, b)
	return a >= b
end
local function eq(a, b)
	return a == b
end
local function ne(a, b)
	return a ~= b
end
local function unm(a)
	return -a
end
local function bnot(a)
	return ~a
end
local function lnot(a)
	return not a
end

-- operations with constant and immediate operands
local function constants(a)
	return a + 1,
		a - 1,
		a + 1.5,
		a * 3,
		a % 3,
		a % -3,
		a // 3,
		a // -3,
		a % 2.5,
		a // 2.5,
		a ^ 2,
		a ^ 0.5,
		a / 2,
		a & 0xff,
		a | 1,
		a ~ 5,
		a << 3,
		a >> 3,
		1 << a,
		a >> 64,
		a << 70,
		a < 5,
		a <= 5,
		a > 5,
		a >= 5,
		a == 5,
		a == 5.5,
		a < 2.5,
		a > 1 << 60,
		a == 1 << 60
end
-- kernels return one value, so check each constant operation through one
local function k1(a)
	return a + 1
end
local function k2(a)
	return a % 3
end
local function k3(a)
	return a % -3
end
local function k4(a)
	return a // 3
end
local function k5(a)
	return a // -3
end
local function k6(a)
	return a % 2.5
end
local function k7(a)
	return a ^ 2
end
local function k8(a)
	return a & 0xff
end
local function k9(a)
	return a >> 3
end
local function k10(a)
	return 1 << a
end
local function k11(a)
	return a << 70
end
local function k12(a)
	return a > 1 << 60
end
local function k13(a)
	return a == 5.5
end
local function k14(a)
	return a < 2.5
end
local function k15(a)
	return a % 0
end
local function k16(a)
	return a // 0
end
local function k17(a)
	return a - -1
end
local function k18(a)
	return a == 1 << 60
end
local function k19(a)
	return a <= 9007199254740993
end
local function k20(a)
	return 9007199254740993 < a
end

local function loopsum(a, b, c)
	local s = 0
	local n = 0
	for i = a, b, c do
		s = s + i
		n = n + 1
		if n >= 50 then
			break
		end
	end
	return s
end
local function loopcount(a, b, c)
	local n = 0
	for _ = a, b, c do
		n = n + 1
		if n >= 1000 then
			return -n
		end
	end
	return n
end
local function loopfloat(n)
	local x = 0
	for i = 1, n do
		x = x + i / 4
	end
	return x
end
local function maybe(n)
	local x = 0
	if n > 0 then
		x = 1.5
	end
	return x * 2
end
local function tern(a)
	return a > 0 and 1 or 2.5
end
local function either(a, b)
	return a or b
end
local function both(a, b)
	return a and b
end
local function nothing(a)
	if a > 0 then
		return
	end
end
local function retnil(_)
	return nil
end
local function multi(a)
	return a, a
end

local fib
fib = function(n)
	if n < 2 then
		return n
	end
	return fib(n - 1) + fib(n - 2)
end
local function fib2(n)
	if n < 2 then
		return n
	end
	return fib2(n - 1) + fib2(n - 2)
end
local function ack(m, n)
	if m == 0 then
		return n + 1
	end
	if n == 0 then
		return ack(m - 1, 1)
	end
	return ack(m - 1, ack(m, n - 1))
end
local isodd
local function iseven(n)
	if n == 0 then
		return true
	end
	return isodd(n - 1)
end
isodd = function(n)
	if n == 0 then
		return false
	end
	return iseven(n - 1)
end
local function depth(n)
	if n == 0 then
		return 0
	end
	return 1 + depth(n - 1)
end
local function tsum(n, acc)
	if n == 0 then
		return acc
	end
	return tsum(n - 1, acc + n)
end
-- many values live across its recursive call, for big native stack frames
local function wide(n)
	if n <= 0 then
		return 0
	end
	local v1 = n * 1
	local v2 = n * 2
	local v3 = n * 3
	local v4 = n * 4
	local v5 = n * 5
	local v6 = n * 6
	local v7 = n * 7
	local v8 = n * 8
	local v9 = n * 9
	local v10 = n * 10
	local v11 = n * 11
	local v12 = n * 12
	local v13 = n * 13
	local v14 = n * 14
	local v15 = n * 15
	local v16 = n * 16
	local v17 = n * 17
	local v18 = n * 18
	local v19 = n * 19
	local v20 = n * 20
	local v21 = n * 21
	local v22 = n * 22
	local v23 = n * 23
	local v24 = n * 24
	local v25 = n * 25
	local v26 = n * 26
	local v27 = n * 27
	local v28 = n * 28
	local v29 = n * 29
	local v30 = n * 30
	local v31 = n * 31
	local v32 = n * 32
	local v33 = n * 33
	local v34 = n * 34
	local v35 = n * 35
	local v36 = n * 36
	local v37 = n * 37
	local v38 = n * 38
	local v39 = n * 39
	local v40 = n * 40
	local v41 = n * 41
	local v42 = n * 42
	local v43 = n * 43
	local v44 = n * 44
	local v45 = n * 45
	local v46 = n * 46
	local v47 = n * 47
	local v48 = n * 48
	local v49 = n * 49
	local v50 = n * 50
	local v51 = n * 51
	local v52 = n * 52
	local v53 = n * 53
	local v54 = n * 54
	local v55 = n * 55
	local v56 = n * 56
	local v57 = n * 57
	local v58 = n * 58
	local v59 = n * 59
	local v60 = n * 60
	local v61 = n * 61
	local v62 = n * 62
	local v63 = n * 63
	local v64 = n * 64
	local v65 = n * 65
	local v66 = n * 66
	local v67 = n * 67
	local v68 = n * 68
	local v69 = n * 69
	local v70 = n * 70
	local v71 = n * 71
	local v72 = n * 72
	local v73 = n * 73
	local v74 = n * 74
	local v75 = n * 75
	local v76 = n * 76
	local v77 = n * 77
	local v78 = n * 78
	local v79 = n * 79
	local v80 = n * 80
	local v81 = n * 81
	local v82 = n * 82
	local v83 = n * 83
	local v84 = n * 84
	local v85 = n * 85
	local v86 = n * 86
	local v87 = n * 87
	local v88 = n * 88
	local v89 = n * 89
	local v90 = n * 90
	local v91 = n * 91
	local v92 = n * 92
	local v93 = n * 93
	local v94 = n * 94
	local v95 = n * 95
	local v96 = n * 96
	local v97 = n * 97
	local v98 = n * 98
	local v99 = n * 99
	local v100 = n * 100
	local v101 = n * 101
	local v102 = n * 102
	local v103 = n * 103
	local v104 = n * 104
	local v105 = n * 105
	local v106 = n * 106
	local v107 = n * 107
	local v108 = n * 108
	local v109 = n * 109
	local v110 = n * 110
	local v111 = n * 111
	local v112 = n * 112
	local v113 = n * 113
	local v114 = n * 114
	local v115 = n * 115
	local v116 = n * 116
	local v117 = n * 117
	local v118 = n * 118
	local v119 = n * 119
	local v120 = n * 120
	return wide(n - 1)
		+ v1
		+ v2
		+ v3
		+ v4
		+ v5
		+ v6
		+ v7
		+ v8
		+ v9
		+ v10
		+ v11
		+ v12
		+ v13
		+ v14
		+ v15
		+ v16
		+ v17
		+ v18
		+ v19
		+ v20
		+ v21
		+ v22
		+ v23
		+ v24
		+ v25
		+ v26
		+ v27
		+ v28
		+ v29
		+ v30
		+ v31
		+ v32
		+ v33
		+ v34
		+ v35
		+ v36
		+ v37
		+ v38
		+ v39
		+ v40
		+ v41
		+ v42
		+ v43
		+ v44
		+ v45
		+ v46
		+ v47
		+ v48
		+ v49
		+ v50
		+ v51
		+ v52
		+ v53
		+ v54
		+ v55
		+ v56
		+ v57
		+ v58
		+ v59
		+ v60
		+ v61
		+ v62
		+ v63
		+ v64
		+ v65
		+ v66
		+ v67
		+ v68
		+ v69
		+ v70
		+ v71
		+ v72
		+ v73
		+ v74
		+ v75
		+ v76
		+ v77
		+ v78
		+ v79
		+ v80
		+ v81
		+ v82
		+ v83
		+ v84
		+ v85
		+ v86
		+ v87
		+ v88
		+ v89
		+ v90
		+ v91
		+ v92
		+ v93
		+ v94
		+ v95
		+ v96
		+ v97
		+ v98
		+ v99
		+ v100
		+ v101
		+ v102
		+ v103
		+ v104
		+ v105
		+ v106
		+ v107
		+ v108
		+ v109
		+ v110
		+ v111
		+ v112
		+ v113
		+ v114
		+ v115
		+ v116
		+ v117
		+ v118
		+ v119
		+ v120
end
local K = 10
local F = 0.25
local function usek(a)
	return a * K + F
end
local function id(a)
	return a
end
local function spread(a, b)
	return add(a, id(b))
end
local function gcd(a, b)
	while b ~= 0 do
		a, b = b, a % b
	end
	return a
end
local function collatz(n)
	local steps = 0
	while n ~= 1 do
		if n % 2 == 0 then
			n = n // 2
		else
			n = 3 * n + 1
		end
		steps = steps + 1
	end
	return steps
end
local function mandel(cr, ci, maxiter)
	local zr, zi = 0, 0
	for i = 1, maxiter do
		local zr2, zi2 = zr * zr, zi * zi
		if zr2 + zi2 > 4 then
			return i
		end
		zi = 2 * zr * zi + ci
		zr = zr2 - zi2 + cr
	end
	return maxiter
end
local function many(a, b, c, d, e)
	return a * b + c * d - e
end
local function primes(n)
	local count = 0
	for i = 2, n do
		local prime = true
		for j = 2, i - 1 do
			if j * j > i then
				break
			end
			if i % j == 0 then
				prime = false
				break
			end
		end
		if prime then
			count = count + 1
		end
	end
	return count
end

-- reassigned after a kernel captures it, so its callers aren't kernels
local function twice(x)
	return x * 2
end
local reassigned = function(x)
	return x
end
local function callsreassigned(a)
	return reassigned(a)
end
reassigned = twice

-- assigned on one path only, so its caller isn't a kernel, and calls nil as the interpreter does
local maybef
if os.time() < 0 then
	maybef = function(x)
		return x
	end
end
local function callsmaybe(a)
	return maybef(a)
end

local nan = 0 / 0
local numbers = {
	0,
	1,
	-1,
	2,
	-2,
	3,
	7,
	-7,
	63,
	64,
	100,
	math.maxinteger,
	math.mininteger,
	math.maxinteger - 1,
	math.mininteger + 1,
	9007199254740992,
	9007199254740993,
	-9007199254740993,
	0.0,
	-0.0,
	0.5,
	-0.5,
	1.0,
	-1.0,
	2.0,
	2.5,
	-2.5,
	3.7,
	64.0,
	1e308,
	-1e308,
	2 ^ 63,
	-(2 ^ 63),
	2 ^ 53,
	2 ^ 60,
	math.huge,
	-math.huge,
	nan,
	1e-310,
}
local others = { '10', '0x10', 'abc', true, false }
local meta = setmetatable({}, {
	__add = function()
		return 'add'
	end,
	__lt = function()
		return true
	end,
	__le = function()
		return false
	end,
	__unm = function()
		return 'unm'
	end,
	__band = function()
		return 'band'
	end,
	__shl = function()
		return 'shl'
	end,
	__mod = function()
		return 'mod'
	end,
	__idiv = function()
		return 'idiv'
	end,
	__pow = function()
		return 'pow'
	end,
	__div = function()
		return 'div'
	end,
	__call = function(_, a, b)
		return add(a, b)
	end,
})

local function show(t)
	local parts = {}
	for i = 1, t.n do
		local v = t[i]
		if math.type(v) then
			parts[i] = string.format('%q', v)
		elseif type(v) == 'table' or type(v) == 'function' then
			parts[i] = type(v)
		else
			parts[i] = tostring(v)
		end
	end
	return table.concat(parts, ',')
end

local out = {}
local function try(f, ...)
	-- called from C (pcall), with a fixed number of results (CALL), with all of them (CALL with C=0) and as a tail call
	out[#out + 1] = show(table.pack(pcall(f, ...)))
	out[#out + 1] = show(table.pack(pcall(function(...)
		local r = f(...)
		return r
	end, ...)))
	out[#out + 1] = show(table.pack(pcall(function(...)
		return select('#', f(...)), f(...)
	end, ...)))
	out[#out + 1] = show(table.pack(pcall(function(...)
		return f(...)
	end, ...)))
end

local binary = { add, sub, mul, div, mod, idiv, pow, band, bor, bxor, shl, shr, lt, le, gt, ge, eq, ne, either, both, many }
local unary = {
	unm,
	bnot,
	lnot,
	constants,
	k1,
	k2,
	k3,
	k4,
	k5,
	k6,
	k7,
	k8,
	k9,
	k10,
	k11,
	k12,
	k13,
	k14,
	k15,
	k16,
	k17,
	k18,
	k19,
	k20,
	maybe,
	tern,
	nothing,
	retnil,
	multi,
	usek,
	callsreassigned,
	callsmaybe,
}

local function run()
	out = {}
	local values = {}
	for _, v in ipairs(numbers) do
		values[#values + 1] = v
	end
	for _, v in ipairs(others) do
		values[#values + 1] = v
	end
	values[#values + 1] = meta
	for _, f in ipairs(unary) do
		for _, a in ipairs(values) do
			try(f, a)
		end
		try(f)
	end
	for _, f in ipairs(binary) do
		for _, a in ipairs(values) do
			for _, b in ipairs(values) do
				try(f, a, b)
			end
		end
		try(f, 1)
	end
	local bounds = { 0, 1, 3, -3, 10, 2.5, -2.5, 0.0, 1e300, -1e300, math.huge, -math.huge, nan, 'x' }
	local steps = { 1, -1, 2, -2, 0, 0.5, -0.5, 0.0, math.maxinteger, math.mininteger, 1 << 62, nan }
	local starts = { 1, 0, -5, 1.5, math.maxinteger - 2, math.mininteger + 2, math.maxinteger, math.mininteger }
	for _, a in ipairs(starts) do
		for _, b in ipairs(bounds) do
			for _, c in ipairs(steps) do
				try(loopsum, a, b, c)
				try(loopcount, a, b, c)
			end
		end
		for _, b in ipairs({ math.maxinteger, math.mininteger, math.maxinteger - 1, math.mininteger + 1 }) do
			for _, c in ipairs({ 1, -1, math.maxinteger, math.mininteger, 3 }) do
				try(loopcount, a, b, c)
			end
		end
	end
	for _, n in ipairs({ 0, 1, 10, 20, 2.0, 2.5, -1, 'x' }) do
		try(fib, n)
		try(fib2, n)
		try(loopfloat, n)
		try(primes, n)
	end
	for _, args in ipairs({ { 0, 0 }, { 1, 1 }, { 2, 3 }, { 3, 3 }, { 2, 300 }, { 2.0, 3 }, { 3, 6 } }) do
		try(ack, args[1], args[2])
	end
	for _, n in ipairs({ 0, 1, 10, 999, 1000, 1001, 5000, 100001, 10.0 }) do
		try(iseven, n)
		try(depth, n)
		try(tsum, n, 0)
		try(tsum, n, 0.5)
	end
	for _, n in ipairs({ 10, 3000, 6000, 10.0 }) do
		try(wide, n)
	end
	for _, args in ipairs({ { 12, 18 }, { 17, 5 }, { -12, 18 }, { 12.0, 18 }, { 7, 0 }, { 0, 0 }, { 1.5, 0.5 } }) do
		try(gcd, args[1], args[2])
	end
	for _, n in ipairs({ 1, 6, 27, 97, 871, 6.0 }) do
		try(collatz, n)
	end
	for _, c in ipairs({ { -0.5, 0.5, 100 }, { 0.3, 0.6, 1000 }, { 0, 0, 50 }, { 1, 1, 10 }, { -2, 0, 50.0 } }) do
		try(mandel, c[1], c[2], c[3])
	end
	try(spread, 1, 2)
	try(spread, 1.5, 2)
	try(meta, 1, 2)
	try(many, 1, 2, 3, 4, 5)
	try(many, 1.5, 2, 3, 4, 5)
	try(many, 1, 2, 3, 4, '5')
	-- in a coroutine, and with a hook set, which turns kernels off
	out[#out + 1] = show(table.pack(coroutine.wrap(function()
		return fib2(15)
	end)()))
	debug.sethook(function() end, 'c')
	out[#out + 1] = show(table.pack(fib2(10), add(1, 2)))
	debug.sethook()
	return table.concat(out, '\n')
end

return { run = run }
