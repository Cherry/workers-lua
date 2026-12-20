-- Renders the docs' Markdown to HTML: the subset they use, which is headings, paragraphs, lists, tables, fenced
-- code and inline code, links and bold text
local highlight = require('highlight')
local html = require('html')

local escape = html.escape

local M = {}

local REPOSITORY = 'https://github.com/Cherry/workers-lua/tree/main/'

-- A heading's id, as GitHub makes it, so links to a section work on GitHub and here alike
function M.slug(text)
	return (text:lower():gsub('[^%w%s%-]', ''):gsub('%s', '-'))
end

-- Where a link in a Markdown file goes. A relative one is resolved from the file's folder (base, docs unless given):
-- docs pages and examples go to their pages here, and anything else in the repository goes to GitHub
function M.href(url, base)
	if url:find('^%a[%w+.-]*:') or url:find('^[#/]') then
		return url
	end
	local path, fragment = url:match('^([^#]*)(.*)$')
	local segments = {}
	for segment in ((base or 'docs') .. '/' .. path):gmatch('[^/]+') do
		if segment == '..' then
			segments[#segments] = nil
		elseif segment ~= '.' then
			segments[#segments + 1] = segment
		end
	end
	local resolved = table.concat(segments, '/')
	local page = resolved:match('^docs/([%w%-]+)%.md$')
	if page then
		return '/docs/' .. page .. fragment
	end
	local example = resolved:match('^examples/([%w%-]+)$')
	if example then
		return '/examples/' .. example .. fragment
	end
	if resolved == 'examples' then
		return '/examples'
	end
	return REPOSITORY .. resolved .. fragment
end

-- Inline Markdown: code spans are set aside first, so nothing inside them is formatted
function M.inline(text, base)
	local spans = {}
	text = text:gsub('`([^`]+)`', function(code)
		spans[#spans + 1] = '<code>' .. escape(code) .. '</code>'
		return '\1' .. #spans .. '\2'
	end)
	text = escape(text)
	text = text:gsub('%[([^%]]+)%]%(([^%)%s]+)%)', function(label, url)
		local href = M.href((url:gsub('&amp;', '&')), base)
		local external = ''
		if href:find('^https?://') then
			external = ' rel="noopener"'
		end
		return '<a href="' .. escape(href) .. '"' .. external .. '>' .. label .. '</a>'
	end)
	text = text:gsub('%*%*(.-)%*%*', '<strong>%1</strong>')
	return (text:gsub('\1(%d+)\2', function(index)
		return spans[tonumber(index)]
	end))
end

-- The text of a heading without its Markdown, for its id and the page's contents
local function plain(text)
	return (text:gsub('`', ''):gsub('%*%*', ''))
end

local function cells(line)
	local row = {}
	line = line:gsub('^%s*|', ''):gsub('|%s*$', '')
	for cell in (line .. '|'):gmatch('(.-)|') do
		row[#row + 1] = cell:match('^%s*(.-)%s*$')
	end
	return row
end

local function isDelimiterRow(line)
	return line ~= nil and line:find('^%s*|?%s*:?%-+:?%s*|') ~= nil
end

local function renderTable(lines, i, out, base)
	local header = cells(lines[i])
	local aligns = {}
	for index, cell in ipairs(cells(lines[i + 1])) do
		if cell:find(':$') then
			aligns[index] = ' class="right"'
		else
			aligns[index] = ''
		end
	end
	local parts = { '<div class="table"><table><thead><tr>' }
	for index, cell in ipairs(header) do
		parts[#parts + 1] = '<th' .. aligns[index] .. '>' .. M.inline(cell, base) .. '</th>'
	end
	parts[#parts + 1] = '</tr></thead><tbody>'
	i = i + 2
	while lines[i] and lines[i]:find('^%s*|') do
		parts[#parts + 1] = '<tr>'
		for index, cell in ipairs(cells(lines[i])) do
			parts[#parts + 1] = '<td' .. (aligns[index] or '') .. '>' .. M.inline(cell, base) .. '</td>'
		end
		parts[#parts + 1] = '</tr>'
		i = i + 1
	end
	parts[#parts + 1] = '</tbody></table></div>'
	out[#out + 1] = table.concat(parts)
	return i
end

local function renderList(lines, i, out, base)
	local ordered = lines[i]:find('^%d+%.%s') ~= nil
	local items = {}
	while lines[i] do
		local item = lines[i]:match('^[%-%*]%s+(.*)$') or lines[i]:match('^%d+%.%s+(.*)$')
		if item then
			items[#items + 1] = item
		elseif #items > 0 and lines[i]:find('^%s+%S') then
			-- an indented line continues the item above it
			items[#items] = items[#items] .. ' ' .. lines[i]:match('^%s*(.-)$')
		else
			break
		end
		i = i + 1
	end
	local tag = ordered and 'ol' or 'ul'
	local parts = { '<' .. tag .. '>' }
	for _, item in ipairs(items) do
		parts[#parts + 1] = '<li>' .. M.inline(item, base) .. '</li>'
	end
	parts[#parts + 1] = '</' .. tag .. '>'
	out[#out + 1] = table.concat(parts)
	return i
end

local function renderCode(lines, i, out)
	local language = lines[i]:match('^```%s*([%w%-]*)')
	local body = {}
	i = i + 1
	while lines[i] and not lines[i]:find('^```') do
		body[#body + 1] = lines[i]
		i = i + 1
	end
	local class = ''
	if language ~= '' then
		class = ' class="language-' .. language .. '"'
	end
	out[#out + 1] = '<div class="code"><pre'
		.. class
		.. '><code>'
		.. highlight.code(table.concat(body, '\n'), language)
		.. '</code></pre></div>'
	return i + 1
end

local function startsBlock(lines, i)
	local line = lines[i]
	return line:find('^```')
		or line:find('^#+%s')
		or line:find('^[%-%*]%s')
		or line:find('^%d+%.%s')
		or line:find('^>')
		or (line:find('^%s*|') and isDelimiterRow(lines[i + 1]))
end

-- A page: its title (the first heading), its HTML without that heading, and its second level headings. base is the
-- folder the Markdown file is in, for its relative links
function M.render(source, base)
	local lines = {}
	for line in (source:gsub('\r\n', '\n') .. '\n'):gmatch('(.-)\n') do
		lines[#lines + 1] = line
	end
	local out = {}
	local title
	local sections = {}
	local i = 1
	while i <= #lines do
		local line = lines[i]
		local hashes, heading = line:match('^(#+)%s+(.-)%s*$')
		if line:find('^%s*$') then
			i = i + 1
		elseif line:find('^```') then
			i = renderCode(lines, i, out)
		elseif hashes then
			local level = #hashes
			if level == 1 and not title then
				title = plain(heading)
			else
				local id = M.slug(plain(heading))
				if level == 2 then
					sections[#sections + 1] = { id = id, title = plain(heading) }
				end
				out[#out + 1] = ('<h%d id="%s"><a href="#%s">%s</a></h%d>'):format(level, id, id, M.inline(heading, base), level)
			end
			i = i + 1
		elseif line:find('^%s*|') and isDelimiterRow(lines[i + 1]) then
			i = renderTable(lines, i, out, base)
		elseif line:find('^[%-%*]%s') or line:find('^%d+%.%s') then
			i = renderList(lines, i, out, base)
		elseif line:find('^>') then
			local quote = {}
			while lines[i] and lines[i]:find('^>') do
				quote[#quote + 1] = lines[i]:match('^>%s?(.*)$')
				i = i + 1
			end
			out[#out + 1] = '<blockquote><p>' .. M.inline(table.concat(quote, ' '), base) .. '</p></blockquote>'
		else
			local paragraph = { line }
			i = i + 1
			while lines[i] and not lines[i]:find('^%s*$') and not startsBlock(lines, i) do
				paragraph[#paragraph + 1] = lines[i]
				i = i + 1
			end
			out[#out + 1] = '<p>' .. M.inline(table.concat(paragraph, ' '), base) .. '</p>'
		end
	end
	return { title = title, html = table.concat(out, '\n'), sections = sections }
end

return M
