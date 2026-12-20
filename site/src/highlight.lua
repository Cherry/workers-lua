-- Syntax highlighting for the docs' code blocks, as HTML with a class on each token
local html = require('html')

local escape = html.escape

local M = {}

local function set(words)
	local result = {}
	for word in words:gmatch('[%a_]+') do
		result[word] = true
	end
	return result
end

local KEYWORDS =
	set('and break do else elseif end false for function global goto if in local nil not or repeat return then true until while')
local BUILTINS =
	set('assert error getmetatable ipairs next pairs pcall print rawget rawset require select setmetatable tonumber tostring type xpcall')

local JSON_KEYWORDS = set('true false null')

local TS_KEYWORDS = set(
	'as async await break case catch class const continue default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of private protected public readonly return static super switch this throw true try type typeof undefined var void while yield'
)
local TS_BUILTINS = set(
	'Array Boolean Date Error Headers JSON Map Math Number Object Promise RegExp Request Response Set String URL console describe expect fetch it test'
)

local SQL_KEYWORDS = set(
	'all alter and as asc autoincrement begin blob boolean by cascade case check commit create current_timestamp default delete desc distinct drop else end exists foreign from group having if in index inner insert integer into is join key left limit not null numeric offset on or order outer pragma primary real references returning right rollback select set table text then timestamp union unique update values when where'
)
local SQL_BUILTINS = set('avg coalesce count datetime ifnull json json_extract length lower max min strftime substr sum upper')

local function token(class, text)
	return '<span class="' .. class .. '">' .. escape(text) .. '</span>'
end

-- The position after a long bracket's close, such as ]==], or the end of the source when it's unclosed
local function longEnd(source, start, equals)
	local _, finish = source:find(']' .. equals .. ']', start, true)
	return finish or #source
end

local function lineEnd(source, start)
	return (source:find('\n', start, true) or #source + 1) - 1
end

-- The end of a /* ... */ comment, or the end of the source when unclosed
local function blockCommentEnd(source, start)
	local _, finish = source:find('*/', start + 2, true)
	return finish or #source
end

-- The end of a quoted string, skipping backslash escapes, stopping at the line end unless multiline
local function quotedEnd(source, start, quote, multiline)
	local length = #source
	local j = start + 1
	while j <= length do
		local c = source:sub(j, j)
		if c == '\\' then
			j = j + 1
		elseif c == quote or (not multiline and c == '\n') then
			break
		end
		j = j + 1
	end
	return math.min(j, length)
end

local function matchNumber(source, i)
	return source:match('^0[xX]%x+', i) or source:match('^%d+%.?%d*[eE][%-+]?%d+', i) or source:match('^%d+%.?%d*', i)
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
			finish = lineEnd(source, i)
			class = 'c'
		else
			equals = source:match('^%[(=*)%[', i)
			if equals then
				finish = longEnd(source, i, equals)
				class = 's'
			else
				local char = source:sub(i, i)
				if char == '"' or char == "'" then
					finish = quotedEnd(source, i, char, false)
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
						local number = matchNumber(source, i)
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

-- JSON and JSONC: object keys, strings, booleans/null, numbers and // or /* */ comments
function M.json(source)
	local out = {}
	local i = 1
	local length = #source
	while i <= length do
		local finish
		local class
		local char = source:sub(i, i)
		if source:find('^//', i) then
			finish = lineEnd(source, i)
			class = 'c'
		elseif source:find('^/%*', i) then
			finish = blockCommentEnd(source, i)
			class = 'c'
		elseif char == '"' then
			finish = quotedEnd(source, i, '"', false)
			-- a string followed by a colon is an object key, distinct from string values
			if source:find('^%s*:', finish + 1) then
				class = 'f'
			else
				class = 's'
			end
		elseif char == '-' and source:find('^%-%d', i) then
			local number = source:match('^%-%d+%.?%d*[eE][%-+]?%d+', i) or source:match('^%-%d+%.?%d*', i)
			finish = i + #number - 1
			class = 'n'
		else
			local word = source:match('^%a+', i)
			if word then
				finish = i + #word - 1
				if JSON_KEYWORDS[word] then
					class = 'k'
				end
			else
				local number = source:match('^%d+%.?%d*[eE][%-+]?%d+', i) or source:match('^%d+%.?%d*', i)
				if number then
					finish = i + #number - 1
					class = 'n'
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
			out[#out + 1] = escape(char)
			i = i + 1
		end
	end
	return table.concat(out)
end

-- TypeScript and JavaScript: comments, strings, template literals, keywords, builtins and numbers
function M.ts(source)
	local out = {}
	local i = 1
	local length = #source
	while i <= length do
		local finish
		local class
		local char = source:sub(i, i)
		if source:find('^//', i) then
			finish = lineEnd(source, i)
			class = 'c'
		elseif source:find('^/%*', i) then
			finish = blockCommentEnd(source, i)
			class = 'c'
		elseif char == '"' or char == "'" or char == '`' then
			finish = quotedEnd(source, i, char, char == '`')
			class = 's'
		else
			local word = source:match('^[%a_$][%w_$]*', i)
			if word then
				finish = i + #word - 1
				if TS_KEYWORDS[word] then
					class = 'k'
				elseif TS_BUILTINS[word] then
					class = 'f'
				end
			else
				local number = matchNumber(source, i)
				if number then
					finish = i + #number - 1
					class = 'n'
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
			out[#out + 1] = escape(char)
			i = i + 1
		end
	end
	return table.concat(out)
end

-- SQL: comments, single-quoted strings, case-insensitive keywords, functions and numbers
function M.sql(source)
	local out = {}
	local i = 1
	local length = #source
	while i <= length do
		local finish
		local class
		local char = source:sub(i, i)
		if source:find('^%-%-', i) then
			finish = lineEnd(source, i)
			class = 'c'
		elseif source:find('^/%*', i) then
			finish = blockCommentEnd(source, i)
			class = 'c'
		elseif char == "'" then
			-- SQL escapes a single quote by doubling it
			local j = i + 1
			while j <= length do
				if source:sub(j, j) == "'" then
					if source:sub(j + 1, j + 1) == "'" then
						j = j + 1
					else
						break
					end
				end
				j = j + 1
			end
			finish = math.min(j, length)
			class = 's'
		else
			local word = source:match('^[%a_][%w_]*', i)
			if word then
				finish = i + #word - 1
				local lower = word:lower()
				if SQL_KEYWORDS[lower] then
					class = 'k'
				elseif SQL_BUILTINS[lower] then
					class = 'f'
				end
			else
				local number = source:match('^%d+%.?%d*', i)
				if number then
					finish = i + #number - 1
					class = 'n'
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
			out[#out + 1] = escape(char)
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
	elseif language == 'sh' or language == 'bash' or language == 'shell' then
		return M.sh(source)
	elseif language == 'json' or language == 'jsonc' then
		return M.json(source)
	elseif language == 'ts' or language == 'js' or language == 'typescript' or language == 'javascript' then
		return M.ts(source)
	elseif language == 'sql' then
		return M.sql(source)
	end
	return escape(source)
end

return M
