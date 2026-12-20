-- Syntax highlighting for the docs' code blocks, as HTML with a class on each token
local html = require('html')

local escape = html.escape

local M = {}

local function set(words)
	local result = {}
	for word in words:gmatch('%a+') do
		result[word] = true
	end
	return result
end

local KEYWORDS =
	set('and break do else elseif end false for function global goto if in local nil not or repeat return then true until while')
local BUILTINS =
	set('assert error getmetatable ipairs next pairs pcall print rawget rawset require select setmetatable tonumber tostring type xpcall')

local function token(class, text)
	return '<span class="' .. class .. '">' .. escape(text) .. '</span>'
end

-- The position after a long bracket's close, such as ]==], or the end of the source when it's unclosed
local function longEnd(source, start, equals)
	local _, finish = source:find(']' .. equals .. ']', start, true)
	return finish or #source
end

function M.lua(source)
	local out = {}
	local i = 1
	local length = #source
	while i <= length do
		local equals = source:match('^%-%-%[(=*)%[', i)
		local finish
		local class
		if equals then
			finish = longEnd(source, i, equals)
			class = 'c'
		elseif source:find('^%-%-', i) then
			finish = (source:find('\n', i, true) or length + 1) - 1
			class = 'c'
		else
			equals = source:match('^%[(=*)%[', i)
			if equals then
				finish = longEnd(source, i, equals)
				class = 's'
			else
				local char = source:sub(i, i)
				if char == '"' or char == "'" then
					-- a quoted string runs to its closing quote, skipping escaped characters, or to the end of the line
					local j = i + 1
					while j <= length do
						local c = source:sub(j, j)
						if c == '\\' then
							j = j + 1
						elseif c == char or c == '\n' then
							break
						end
						j = j + 1
					end
					finish = math.min(j, length)
					class = 's'
				else
					local word = source:match('^[%a_][%w_]*', i)
					if word then
						finish = i + #word - 1
						if KEYWORDS[word] then
							class = 'k'
						elseif BUILTINS[word] then
							class = 'f'
						end
					else
						local number = source:match('^0[xX]%x+', i)
							or source:match('^%d+%.?%d*[eE][%-+]?%d+', i)
							or source:match('^%d+%.?%d*', i)
						if number then
							finish = i + #number - 1
							class = 'n'
						end
					end
				end
			end
		end
		if finish then
			local text = source:sub(i, finish)
			if class then
				out[#out + 1] = token(class, text)
			else
				out[#out + 1] = escape(text)
			end
			i = finish + 1
		else
			out[#out + 1] = escape(source:sub(i, i))
			i = i + 1
		end
	end
	return table.concat(out)
end

-- Shell sessions: comments after a #, as in `node --run test   # lint and test`
function M.sh(source)
	local out = {}
	for line in (source .. '\n'):gmatch('(.-)\n') do
		local code, comment = line:match('^(.-)(%s#.*)$')
		if not code and line:find('^#') then
			code, comment = '', line
		end
		if comment then
			out[#out + 1] = escape(code) .. token('c', comment)
		else
			out[#out + 1] = escape(line)
		end
	end
	return table.concat(out, '\n')
end

-- The highlighted HTML of a code block, or its escaped text for a language without highlighting
function M.code(source, language)
	if language == 'lua' then
		return M.lua(source)
	elseif language == 'sh' then
		return M.sh(source)
	end
	return escape(source)
end

return M
