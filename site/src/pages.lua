-- The docs in the order the sidebar lists them, each from docs/<slug>.md
local M = {}

M.groups = {
	{
		title = 'Start',
		pages = {
			{ slug = 'getting-started', title = 'Getting started' },
			{ slug = 'handlers', title = 'Handlers and exports' },
			{ slug = 'bindings', title = 'Bindings' },
			{ slug = 'types', title = 'Types' },
			{ slug = 'testing', title = 'Testing' },
		},
	},
	{
		title = 'The Lua API',
		pages = {
			{ slug = 'js-values', title = 'JavaScript values' },
			{ slug = 'worker-module', title = 'The worker module' },
			{ slug = 'router', title = 'The router' },
			{ slug = 'errors', title = 'Errors' },
		},
	},
	{
		title = 'Inside',
		pages = {
			{ slug = 'how-it-works', title = 'How it works' },
			{ slug = 'performance', title = 'Performance' },
			{ slug = 'limitations', title = 'Limitations' },
		},
	},
}

-- Every page in order, with its position, for previous and next links
M.list = {}
M.bySlug = {}
for _, group in ipairs(M.groups) do
	for _, page in ipairs(group.pages) do
		M.list[#M.list + 1] = page
		page.index = #M.list
		page.href = '/docs/' .. page.slug
		M.bySlug[page.slug] = page
	end
end

return M
