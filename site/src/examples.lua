-- The examples: a list of them, and a page for each with its README and its source. The build copies both from the
-- repository's examples/ into the assets, with an index of them, so nothing about an example is written twice.
local docs = require('docs')
local highlight = require('highlight')
local html = require('html')
local layout = require('layout')
local markdown = require('markdown')
local worker = require('worker')

local escape = html.escape

local M = {}

local index

-- The build's index of the examples, read once per isolate. read(path) gives the text of an asset.
function M.index(read)
	if not index then
		local list = worker.json.decode(read('/examples/index.json'))
		local bySlug = {}
		for position, example in ipairs(list) do
			example.href = '/examples/' .. example.slug
			example.position = position
			bySlug[example.slug] = example
		end
		index = { list = list, bySlug = bySlug, groups = { { title = 'Examples', pages = list } } }
	end
	return index
end

-- The page that lists every example with the summary its README starts with
function M.list(read, origin)
	local examples = M.index(read)
	local parts = {
		'<p>Each example is a whole Worker, with its config and often its tests. They live in the repository’s ',
		'<a href="' .. layout.REPOSITORY .. '/tree/main/examples">examples</a> folder, and each is tested there.</p>',
		'<div class="table"><table><thead><tr><th>Example</th><th>Shows</th></tr></thead><tbody>',
	}
	for _, example in ipairs(examples.list) do
		parts[#parts + 1] = '<tr><td class="name"><a href="' .. example.href .. '">' .. escape(example.title) .. '</a></td><td>'
		parts[#parts + 1] = markdown.inline(example.summary, 'examples/' .. example.slug) .. '</td></tr>'
	end
	parts[#parts + 1] = '</tbody></table></div>'
	return docs.frame({
		title = 'Examples',
		html = table.concat(parts),
		sections = {},
		label = 'Examples',
		groups = examples.groups,
		current = '/examples',
		sources = {},
		origin = origin,
	})
end

-- An example's page: its README, then each of its source files
function M.page(example, read, origin)
	local examples = M.index(read)
	local folder = 'examples/' .. example.slug
	local readme = example.href .. '/README.md'
	local rendered = markdown.render(read(readme), folder)
	local parts = { rendered.html, '<h2 id="source"><a href="#source">Source</a></h2>' }
	local sections = rendered.sections
	sections[#sections + 1] = { id = 'source', title = 'Source' }
	for _, file in ipairs(example.files) do
		local id = markdown.slug(file)
		local language = file:match('%.(%w+)$')
		sections[#sections + 1] = { id = id, title = file }
		parts[#parts + 1] = ('<h3 id="%s"><a href="#%s">%s</a></h3>'):format(id, id, escape(file))
		local source = read(example.href .. '/' .. file):gsub('%s+$', '')
		parts[#parts + 1] = '<div class="code"><pre class="language-'
			.. language
			.. '"><code>'
			.. highlight.code(source, language)
			.. '</code></pre></div>'
	end
	return docs.frame({
		title = rendered.title,
		html = table.concat(parts, '\n'),
		sections = sections,
		label = 'Examples',
		groups = examples.groups,
		current = example.href,
		previous = examples.list[example.position - 1],
		following = examples.list[example.position + 1],
		sources = {
			{ href = layout.REPOSITORY .. '/tree/main/' .. folder, title = 'View on GitHub' },
			{ href = readme, title = 'View as Markdown' },
		},
		markdown = readme,
		origin = origin,
	})
end

return M
