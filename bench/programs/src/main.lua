-- CPU-bound programs bench/cpu.ts times, each returning a result that has to match between builds
local programs = {}

-- method calls and fields: objects as most Lua code writes them
local Account = {}
Account.__index = Account

function Account.new(balance)
	return setmetatable({ balance = balance, count = 0 }, Account)
end

function Account:deposit(amount)
	self.balance = self.balance + amount
	self.count = self.count + 1
end

function Account:total()
	return self.balance + self.count
end

function programs.methods()
	local account = Account.new(10)
	for i = 1, 300000 do
		account:deposit(i)
	end
	return account:total()
end

-- small functions called from a loop, and calling each other
local function clamp(value, low, high)
	if value < low then
		return low
	elseif value > high then
		return high
	end
	return value
end

local function scale(point, factor)
	return clamp(point.x * factor, 0, 100) + clamp(point.y * factor, 0, 100)
end

function programs.calls()
	local point = { x = 3, y = 50 }
	local sum = 0
	for i = 1, 200000 do
		sum = sum + scale(point, i % 5)
	end
	return sum
end

-- closures over upvalues, passed to higher-order functions
local function map(list, fn)
	local out = {}
	for i = 1, #list do
		out[i] = fn(list[i])
	end
	return out
end

local function filter(list, fn)
	local out = {}
	for _, value in ipairs(list) do
		if fn(value) then
			out[#out + 1] = value
		end
	end
	return out
end

local function reduce(list, fn, value)
	for i = 1, #list do
		value = fn(value, list[i])
	end
	return value
end

function programs.closures()
	local list = {}
	for i = 1, 1000 do
		list[i] = i
	end
	local total = 0
	for round = 1, 60 do
		local doubled = map(list, function(value)
			return value * 2 + round
		end)
		local even = filter(doubled, function(value)
			return value % 3 == 0
		end)
		total = total + reduce(even, function(left, right)
			return left + right
		end, 0)
	end
	return total
end

-- recursion that allocates
local function tree(depth)
	if depth == 0 then
		return {}
	end
	return { tree(depth - 1), tree(depth - 1) }
end

local function check(node)
	if node[1] then
		return 1 + check(node[1]) + check(node[2])
	end
	return 1
end

function programs.trees()
	local total = 0
	for _ = 1, 12 do
		total = total + check(tree(11))
	end
	return total
end

-- floats in records
function programs.nbody()
	local bodies = {}
	for i = 1, 5 do
		bodies[i] = { x = i * 1.5, y = i * 0.7, z = i * 0.3, vx = 0.0, vy = 0.01 * i, vz = 0.0, mass = 1.0 / i }
	end
	for _ = 1, 6000 do
		for i = 1, #bodies do
			local a = bodies[i]
			for j = i + 1, #bodies do
				local b = bodies[j]
				local dx, dy, dz = a.x - b.x, a.y - b.y, a.z - b.z
				local d2 = dx * dx + dy * dy + dz * dz + 0.01
				local mag = 0.001 / (d2 * d2 ^ 0.5)
				a.vx = a.vx - dx * b.mass * mag
				a.vy = a.vy - dy * b.mass * mag
				a.vz = a.vz - dz * b.mass * mag
				b.vx = b.vx + dx * a.mass * mag
				b.vy = b.vy + dy * a.mass * mag
				b.vz = b.vz + dz * a.mass * mag
			end
		end
		for _, body in ipairs(bodies) do
			body.x = body.x + 0.001 * body.vx
			body.y = body.y + 0.001 * body.vy
			body.z = body.z + 0.001 * body.vz
		end
	end
	return string.format('%.9f', bodies[1].x + bodies[5].vy)
end

-- nested loops over arrays
function programs.sieve()
	local count = 0
	for _ = 1, 4 do
		local composite = {}
		for i = 1, 60000 do
			composite[i] = false
		end
		count = 0
		for i = 2, 60000 do
			if not composite[i] then
				count = count + 1
				for j = i * i, 60000, i do
					composite[j] = true
				end
			end
		end
	end
	return count
end

function programs.matrix()
	local n = 70
	local function make(seed)
		local rows = {}
		for i = 1, n do
			local row = {}
			for j = 1, n do
				row[j] = (i * seed + j) % 10 + 0.5
			end
			rows[i] = row
		end
		return rows
	end
	local a, b, c = make(3), make(7), {}
	for i = 1, n do
		local row, out = a[i], {}
		for j = 1, n do
			local sum = 0.0
			for k = 1, n do
				sum = sum + row[k] * b[k][j]
			end
			out[j] = sum
		end
		c[i] = out
	end
	return string.format('%.3f', c[1][1] + c[n][n] + c[n // 2][3])
end

-- strings: byte loops, matching, splitting and building
function programs.bytes()
	local text = string.rep('The quick brown fox jumps over the lazy dog. ', 200)
	local hash = 5381
	for _ = 1, 6 do
		for i = 1, #text do
			hash = (hash * 33 + string.byte(text, i)) & 0xffffffff
		end
	end
	return hash
end

function programs.escape()
	local replace = { ['<'] = '&lt;', ['>'] = '&gt;', ['&'] = '&amp;', ['"'] = '&quot;' }
	local text = string.rep('<a href="/x?a=1&b=2">Some plain text here</a> and more ', 40)
	local size = 0
	for _ = 1, 40 do
		size = size + #text:gsub('[<>&"]', replace)
	end
	return size
end

function programs.split()
	local line = 'id=42; name=bench; path=/a/b/c; theme=dark; token=abcdef0123456789'
	local total = 0
	for _ = 1, 4000 do
		for key, value in line:gmatch('(%w+)=([^;]+)') do
			total = total + #key + #value
		end
	end
	return total
end

function programs.concat()
	local size = 0
	for round = 1, 20 do
		local parts = {}
		for i = 1, 1000 do
			parts[#parts + 1] = 'item-' .. i .. ':' .. round
		end
		size = size + #table.concat(parts, ',')
	end
	return size
end

-- a JSON encoder written in Lua: type dispatch, recursion and string building
local encode

local function encodeString(value)
	return '"' .. value:gsub('["\\]', '\\%0') .. '"'
end

encode = function(value, out)
	local kind = type(value)
	if kind == 'table' then
		if value[1] ~= nil then
			out[#out + 1] = '['
			for i, item in ipairs(value) do
				if i > 1 then
					out[#out + 1] = ','
				end
				encode(item, out)
			end
			out[#out + 1] = ']'
		else
			out[#out + 1] = '{'
			for i, key in ipairs(value.keys) do
				if i > 1 then
					out[#out + 1] = ','
				end
				out[#out + 1] = encodeString(key)
				out[#out + 1] = ':'
				encode(value[key], out)
			end
			out[#out + 1] = '}'
		end
	elseif kind == 'string' then
		out[#out + 1] = encodeString(value)
	else
		out[#out + 1] = tostring(value)
	end
end

function programs.json()
	local rows = {}
	for i = 1, 100 do
		rows[i] = {
			keys = { 'id', 'name', 'tags', 'active' },
			id = i,
			name = 'row ' .. i,
			tags = { 'a', 'b', 'c' },
			active = i % 2 == 0,
		}
	end
	local size = 0
	for _ = 1, 20 do
		local out = {}
		encode(rows, out)
		size = size + #table.concat(out)
	end
	return size
end

-- sorting with a comparison function, which C calls back into Lua for
function programs.sort()
	local seed = 42
	local total = 0
	for _ = 1, 10 do
		local rows = {}
		for i = 1, 1500 do
			seed = (seed * 1103515245 + 12345) & 0x7fffffff
			rows[i] = { id = i, score = seed % 1000 }
		end
		table.sort(rows, function(left, right)
			if left.score ~= right.score then
				return left.score < right.score
			end
			return left.id < right.id
		end)
		total = total + rows[1].id + rows[1500].id
	end
	return total
end

-- backtracking with arrays and recursion
local function place(n, row, columns, left, right)
	if row > n then
		return 1
	end
	local found = 0
	for column = 1, n do
		if not columns[column] and not left[row + column] and not right[row - column + n] then
			columns[column], left[row + column], right[row - column + n] = true, true, true
			found = found + place(n, row + 1, columns, left, right)
			columns[column], left[row + column], right[row - column + n] = false, false, false
		end
	end
	return found
end

function programs.queens()
	return place(8, 1, {}, {}, {})
end

function programs.coroutines()
	local sum = 0
	local producer = coroutine.wrap(function()
		for i = 1, 30000 do
			coroutine.yield(i)
		end
	end)
	for _ = 1, 30000 do
		sum = sum + producer()
	end
	return sum
end

return programs
