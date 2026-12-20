-- The HTML around every page: the head, the header and the footer
local html = require('html')

local escape = html.escape

local M = {}

M.REPOSITORY = 'https://github.com/Cherry/workers-lua'

local LOGO =
	[[<svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true"><circle cx="15" cy="17" r="11" fill="#e9e6df"/><circle cx="19" cy="13" r="8" fill="#111113"/><circle cx="26" cy="6" r="3.5" fill="#f0c060"/></svg>]]

-- options: title, description, body (HTML), class for the <body>, and origin, which the page is served from
function M.page(options)
	local title = 'workers-lua'
	if options.title then
		title = options.title .. ' · workers-lua'
	end
	title = escape(title)
	local description = escape(options.description or 'Write Cloudflare Workers in Lua.')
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
		'<meta name="color-scheme" content="dark">\n',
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
		'<nav aria-label="Site"><a href="/docs/getting-started">Docs</a><a href="/docs/getting-started#examples">Examples</a>',
		'<a href="/docs/performance">Performance</a><a href="',
		M.REPOSITORY,
		'">GitHub</a></nav>',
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
