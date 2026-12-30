-- The HTML around every page: the head, the header and the footer
local html = require('html')

local escape = html.escape

local M = {}

M.REPOSITORY = 'https://github.com/Cherry/workers-lua'

-- Fixed, because the site also answers over HTTP and on preview hostnames
local CANONICAL_ORIGIN = 'https://workers-lua.jross.dev'

-- The classes take their fills from the stylesheet, so the crescent shows on a light ground as well as a dark one
local LOGO =
	[[<svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true"><circle class="body" cx="15" cy="17" r="11"/><circle class="cut" cx="19" cy="13" r="8"/><circle class="star" cx="26" cy="6" r="3.5"/></svg>]]

-- Hidden until site.js shows it, since it needs the script to work
local THEME_TOGGLE =
	[[<button class="theme" type="button" hidden><svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/></svg></button>]]

-- options: title, description, body (HTML), class for the <body>, origin, which the page is served from, path, which
-- the canonical link names, and markdown, the path of the same page as Markdown
function M.page(options)
	local title = 'workers-lua'
	if options.title then
		title = options.title .. ' · workers-lua'
	end
	title = escape(title)
	local description = escape(options.description or 'Write Cloudflare Workers in Lua.')
	local alternate = ''
	if options.markdown then
		alternate = '<link rel="alternate" type="text/markdown" href="' .. escape(options.origin .. options.markdown) .. '">\n'
	end
	local canonical = ''
	if options.path then
		canonical = '<link rel="canonical" href="' .. escape(CANONICAL_ORIGIN .. options.path) .. '">\n'
	end
	return table.concat({
		'<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n',
		'<meta name="viewport" content="width=device-width, initial-scale=1">\n',
		'<title>',
		title,
		'</title>\n',
		'<meta name="description" content="',
		description,
		'">\n',
		'<meta property="og:type" content="website">\n',
		'<meta property="og:title" content="',
		title,
		'">\n',
		'<meta property="og:description" content="',
		description,
		'">\n',
		-- sites that show a link's image only fetch an absolute URL
		'<meta property="og:image" content="',
		escape(options.origin),
		'/og.png">\n',
		'<meta property="og:image:width" content="1200">\n',
		'<meta property="og:image:height" content="630">\n',
		'<meta property="og:image:alt" content="Write Cloudflare Workers in Lua, beside a Worker written in Lua.">\n',
		'<meta name="twitter:card" content="summary_large_image">\n',
		'<meta name="color-scheme" content="light dark">\n',
		-- not deferred: it sets a theme chosen with the toggle before the page paints, and the CSP allows no inline script
		'<script src="/theme.js"></script>\n',
		canonical,
		alternate,
		'<link rel="icon" href="/favicon.svg" type="image/svg+xml">\n',
		'<link rel="preconnect" href="https://fonts.googleapis.com">\n',
		'<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n',
		'<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;600&family=Space+Grotesk:wght@500;700&display=swap">\n',
		'<link rel="stylesheet" href="/styles.css">\n',
		'<script src="/site.js" defer></script>\n',
		'</head>\n<body class="',
		options.class or '',
		'">\n',
		'<header class="top"><div class="wrap">',
		'<a class="brand" href="/">',
		LOGO,
		'workers-lua</a>',
		'<nav aria-label="Site"><a href="/docs/getting-started">Docs</a><a href="/examples">Examples</a>',
		'<a href="/docs/performance">Performance</a><a href="',
		M.REPOSITORY,
		'">GitHub</a>',
		THEME_TOGGLE,
		'</nav>',
		'</div></header>\n',
		options.body,
		'\n<footer class="bottom"><div class="wrap">',
		'<span>This site is a Worker written in Lua with workers-lua.</span>',
		'<span class="links"><a href="',
		M.REPOSITORY,
		'/tree/main/site">Its source</a><a href="https://www.npmjs.com/package/workers-lua">npm</a>',
		'<a href="',
		M.REPOSITORY,
		'/blob/main/LICENSE">MIT licence</a></span>',
		'</div></footer>\n</body>\n</html>\n',
	})
end

return M
