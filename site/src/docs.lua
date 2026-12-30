-- A page of the docs or the examples: a sidebar, the article, its contents and links to the pages either side
local html = require('html')
local layout = require('layout')
local pages = require('pages')

local escape = html.escape

local M = {}

local function sidebar(label, groups, current)
	local parts = { '<details class="sidebar" open><summary>', label, '</summary><nav aria-label="', label, '">' }
	for _, group in ipairs(groups) do
		parts[#parts + 1] = '<p class="group">' .. escape(group.title) .. '</p><ul>'
		for _, page in ipairs(group.pages) do
			local attributes = ''
			if page.href == current then
				attributes = ' aria-current="page"'
			end
			parts[#parts + 1] = '<li><a href="' .. page.href .. '"' .. attributes .. '>' .. escape(page.title) .. '</a></li>'
		end
		parts[#parts + 1] = '</ul>'
	end
	parts[#parts + 1] = '</nav></details>'
	return table.concat(parts)
end

local function contents(sections, sources)
	local parts = { '<aside class="contents">' }
	if #sections > 0 then
		parts[#parts + 1] = '<p>On this page</p><ul>'
		for _, section in ipairs(sections) do
			parts[#parts + 1] = '<li><a href="#' .. section.id .. '">' .. escape(section.title) .. '</a></li>'
		end
		parts[#parts + 1] = '</ul>'
	end
	for _, source in ipairs(sources) do
		parts[#parts + 1] = '<a class="source" href="' .. source.href .. '">' .. source.title .. '</a>'
	end
	parts[#parts + 1] = '</aside>'
	return table.concat(parts)
end

local function pager(previous, following)
	local parts = { '<nav class="pager" aria-label="Previous and next">' }
	if previous then
		parts[#parts + 1] = '<a href="' .. previous.href .. '"><span>Previous</span>' .. escape(previous.title) .. '</a>'
	end
	if following then
		parts[#parts + 1] = '<a class="next" href="' .. following.href .. '"><span>Next</span>' .. escape(following.title) .. '</a>'
	end
	parts[#parts + 1] = '</nav>'
	return table.concat(parts)
end

-- The whole HTML of a page. options: title, html and sections (the article), label and groups (the sidebar, whose
-- pages each have an href and a title), current (this page's href), previous and following (pages), sources (links
-- under the contents), markdown (the path of the page as Markdown) and origin
function M.frame(options)
	local body = table.concat({
		'<div class="docs wrap">',
		sidebar(options.label, options.groups, options.current),
		'<main><article class="prose"><h1>',
		escape(options.title),
		'</h1>\n',
		options.html,
		'</article>',
		pager(options.previous, options.following),
		'</main>',
		contents(options.sections, options.sources),
		'</div>',
	})
	return layout.page({
		title = options.title,
		body = body,
		class = 'docs-page',
		origin = options.origin,
		path = options.current,
		markdown = options.markdown,
	})
end

-- A docs page, from its entry in pages, its rendered Markdown and the origin it is served from
function M.page(page, rendered, origin)
	local markdown = page.href .. '.md'
	return M.frame({
		title = rendered.title or page.title,
		html = rendered.html,
		sections = rendered.sections,
		label = 'Docs',
		groups = pages.groups,
		current = page.href,
		previous = pages.list[page.index - 1],
		following = pages.list[page.index + 1],
		sources = {
			{ href = layout.REPOSITORY .. '/blob/main/docs/' .. page.slug .. '.md', title = 'Edit this page on GitHub' },
			{ href = markdown, title = 'View as Markdown' },
		},
		markdown = markdown,
		origin = origin,
	})
end

return M
