local highlight = require('highlight')
local markdown = require('markdown')
local test = require('worker.test')

local describe, it, expect = test.describe, test.it, test.expect

describe('markdown', function()
	it('takes the title from the first heading and lists the second level ones', function()
		local page = markdown.render('# Testing\n\nIntro.\n\n## Lua tests\n\nText.\n\n### Deeper\n')
		expect(page.title):toBe('Testing')
		expect(page.sections):toEqual({ { id = 'lua-tests', title = 'Lua tests' } })
		expect(page.html).never:toContain('<h1')
		expect(page.html):toContain('<h3 id="deeper">')
	end)

	it('makes heading ids as GitHub does', function()
		expect(markdown.slug('Why not LuaJIT?')):toBe('why-not-luajit')
		expect(markdown.slug('JavaScript tests with the test server')):toBe('javascript-tests-with-the-test-server')
	end)

	it('points links at docs pages, examples and the repository', function()
		expect(markdown.href('testing.md')):toBe('/docs/testing')
		expect(markdown.href('handlers.md#exports')):toBe('/docs/handlers#exports')
		expect(markdown.href('../examples/kv')):toBe('/examples/kv')
		expect(markdown.href('../examples')):toBe('/examples')
		expect(markdown.href('../bench/README.md')):toBe('https://github.com/Cherry/workers-lua/tree/main/bench/README.md')
		expect(markdown.href('https://lua.org')):toBe('https://lua.org')
		expect(markdown.href('#lua-tests')):toBe('#lua-tests')
	end)

	it('resolves the links of an example from its own folder', function()
		expect(markdown.href('../../docs/testing.md#lua-tests', 'examples/kv')):toBe('/docs/testing#lua-tests')
		expect(markdown.href('../rpc-server', 'examples/rpc-client')):toBe('/examples/rpc-server')
		expect(markdown.href('test/notes.test.lua', 'examples/kv')):toBe(
			'https://github.com/Cherry/workers-lua/tree/main/examples/kv/test/notes.test.lua'
		)
	end)

	it('escapes HTML and leaves code spans alone', function()
		local html = markdown.inline('a <b> and `**not bold** <i>` with **bold**')
		expect(html):toBe('a &lt;b&gt; and <code>**not bold** &lt;i&gt;</code> with <strong>bold</strong>')
	end)

	it('renders a link whose text is code', function()
		expect(markdown.inline('[`worker.router`](router.md)')):toBe('<a href="/docs/router"><code>worker.router</code></a>')
	end)

	it('renders tables with right aligned columns', function()
		local page = markdown.render('| | Lua |\n| ---: | ---: |\n| `GET /` | 183 µs |\n')
		expect(page.html):toContain('<th class="right">Lua</th>')
		expect(page.html):toContain('<td class="right"><code>GET /</code></td>')
	end)

	it('renders lists, joining indented lines to their item', function()
		local page = markdown.render('- one\n  more\n- two\n\n1. first\n')
		expect(page.html):toBe('<ul><li>one more</li><li>two</li></ul>\n<ol><li>first</li></ol>')
	end)

	it('keeps a code block as it is, highlighted for its language', function()
		local page = markdown.render('```lua\nlocal x = "<a>" -- note\n```\n\n```\n**plain**\n```\n')
		expect(page.html):toContain(
			'<span class="k">local</span> x = <span class="s">&quot;&lt;a&gt;&quot;</span> <span class="c">-- note</span>'
		)
		expect(page.html):toContain('<pre><code>**plain**</code></pre>')
	end)

	it('joins the lines of a paragraph until a block starts', function()
		local page = markdown.render('one\ntwo\n- item\n')
		expect(page.html):toBe('<p>one two</p>\n<ul><li>item</li></ul>')
	end)
end)

describe('highlight', function()
	it('marks keywords, builtins, strings, numbers and comments', function()
		expect(highlight.lua('return tostring(0x1F) .. [[a]]')):toBe(
			'<span class="k">return</span> <span class="f">tostring</span>(<span class="n">0x1F</span>) .. <span class="s">[[a]]</span>'
		)
	end)

	it('ends a quoted string at its closing quote, past escaped quotes', function()
		expect(highlight.lua("'it\\'s' x")):toBe('<span class="s">&#39;it\\&#39;s&#39;</span> x')
	end)

	it('reads a long comment to its close', function()
		expect(highlight.lua('--[==[ a ]] b ]==] c')):toBe('<span class="c">--[==[ a ]] b ]==]</span> c')
	end)

	it('marks shell comments', function()
		expect(highlight.sh('npx workers-lua test   # every test')):toBe('npx workers-lua test  <span class="c"> # every test</span>')
	end)

	it('marks JSON and JSONC keys, values, numbers and comments', function()
		expect(highlight.code('{\n\t// note\n\t"name": "app",\n\t"ok": true,\n\t"n": -42\n}', 'jsonc')):toBe(
			'{\n\t<span class="c">// note</span>\n\t<span class="f">&quot;name&quot;</span>: <span class="s">&quot;app&quot;</span>,\n\t<span class="f">&quot;ok&quot;</span>: <span class="k">true</span>,\n\t<span class="f">&quot;n&quot;</span>: <span class="n">-42</span>\n}'
		)
	end)

	it('marks TypeScript keywords, builtins, strings, numbers and comments', function()
		expect(highlight.code("const n = fetch('x') // ok\nreturn 42", 'ts')):toBe(
			'<span class="k">const</span> n = <span class="f">fetch</span>(<span class="s">&#39;x&#39;</span>) <span class="c">// ok</span>\n<span class="k">return</span> <span class="n">42</span>'
		)
	end)

	it('marks SQL keywords, functions, strings and comments', function()
		expect(highlight.code("-- init\nSELECT datetime('now'), 1", 'sql')):toBe(
			'<span class="c">-- init</span>\n<span class="k">SELECT</span> <span class="f">datetime</span>(<span class="s">&#39;now&#39;</span>), <span class="n">1</span>'
		)
	end)
end)
