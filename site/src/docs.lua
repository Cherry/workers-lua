-- A docs page: the sidebar, the rendered Markdown, its contents and links to the pages either side
local html = require('html')
local layout = require('layout')
local pages = require('pages')

local escape = html.escape

local M = {}

local function sidebar(current)
	local parts = { '<details class="sidebar" open><summary>Docs</summary><nav aria-label="Docs">' }
	for _, group in ipairs(pages.groups) do
		parts[#parts + 1] = '<p class="group">' .. escape(group.title) .. '</p><ul>'
		for _, page in ipairs(group.pages) do
			local attributes = ''
			if page.slug == current then
				attributes = ' aria-current="page"'
			end
			parts[#parts + 1] = '<li><a href="/docs/' .. page.slug .. '"' .. attributes .. '>' .. escape(page.title) .. '</a></li>'
		end
		parts[#parts + 1] = '</ul>'
	end
	parts[#parts + 1] = '</nav></details>'
	return table.concat(parts)
end

local function contents(slug, sections)
	local parts = { '<aside class="contents">' }
	if #sections > 0 then
		parts[#parts + 1] = '<p>On this page</p><ul>'
		for _, section in ipairs(sections) do
			parts[#parts + 1] = '<li><a href="#' .. section.id .. '">' .. escape(section.title) .. '</a></li>'
		end
		parts[#parts + 1] = '</ul>'
	end
	parts[#parts + 1] = '<a class="source" href="' .. layout.REPOSITORY .. '/blob/main/docs/' .. slug .. '.md">Edit this page on GitHub</a>'
	parts[#parts + 1] = '<a class="source" href="/docs/' .. slug .. '.md">View as Markdown</a>'
	parts[#parts + 1] = '</aside>'
	return table.concat(parts)
end

local function pager(page)
	local parts = { '<nav class="pager" aria-label="Previous and next">' }
	local previous = pages.list[page.index - 1]
	local following = pages.list[page.index + 1]
	if previous then
		parts[#parts + 1] = '<a href="/docs/' .. previous.slug .. '"><span>Previous</span>' .. escape(previous.title) .. '</a>'
	end
	if following then
		parts[#parts + 1] = '<a class="next" href="/docs/' .. following.slug .. '"><span>Next</span>' .. escape(following.title) .. '</a>'
	end
	parts[#parts + 1] = '</nav>'
	return table.concat(parts)
end

-- The whole HTML of a page, from its entry in pages, its rendered Markdown and the origin it is served from
function M.page(page, rendered, origin)
	local title = rendered.title or page.title
	local body = table.concat({
		'<div class="docs wrap">',
		sidebar(page.slug),
		'<main><article class="prose"><h1>',
		escape(title),
		'</h1>\n',
		rendered.html,
		'</article>',
		pager(page),
		'</main>',
		contents(page.slug, rendered.sections),
		'</div>',
	})
	return layout.page({ title = title, body = body, class = 'docs-page', origin = origin })
end

return M
