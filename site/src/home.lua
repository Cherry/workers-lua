-- The home page, rendered once per isolate
local highlight = require('highlight')
local layout = require('layout')

local SAMPLE = [[
local worker = require('worker')
local Router = require('worker.router')
local router = Router.new()

router:get('/visits', function(_, route)
	local kv = route.env.VISITS
	-- KV's promise is waited on for you
	local count = tonumber(kv:get('count') or '0') + 1
	kv:put('count', tostring(count))
	return worker.Response.text('Visit ' .. count)
end)

return router]]

local FEATURES = [[
<section class="features wrap">
	<div><h2>Every binding</h2><p>KV, D1, R2, Durable Objects, Queues, Workflows, RPC and WebSockets are on <code>env</code>, as in JavaScript.</p></div>
	<div><h2>No async code</h2><p>A call that returns a promise in JavaScript returns its value in Lua. A coroutine waits for it.</p></div>
	<div><h2>Types and tests</h2><p>Types for the Lua language server, including your bindings. Tests in <code>*.test.lua</code> run in workerd.</p></div>
	<div><h2>Compiled at build time</h2><p>Numeric functions compile to WebAssembly before you deploy, and run about as fast as Rust.</p></div>
</section>]]

-- Mean time per request in workerd, from docs/performance.md
local BENCHMARKS = {
	{ 'GET / text', '169 µs', '194 µs', '205 µs', '1239 µs', '147 µs' },
	{ 'POST /echo', '233 µs', '266 µs', '270 µs', '1531 µs', '197 µs' },
	{ 'GET /kv', '832 µs', '869 µs', '878 µs', '2004 µs', '782 µs' },
	{ '/fib/25', '440 µs', '440 µs', '440 µs', '1615 µs', '845 µs' },
	{ 'upload, gzip', '162 KiB', '78 KiB', '32 KiB', '574 KiB', '1 KiB' },
}

local function benchmarks()
	local rows = {}
	for _, row in ipairs(BENCHMARKS) do
		rows[#rows + 1] = ('<tr><td><code>%s</code></td><td class="lua">%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>'):format(
			table.unpack(row)
		)
	end
	return table.concat({
		'<section class="benchmarks wrap"><div class="intro">',
		'<h2>Faster than Rust, C and Go on typical requests</h2>',
		'<p>One small Worker written in Lua, Rust, C, Go (with TinyGo) and JavaScript, run in workerd. Times are the mean per request.</p>',
		'<a href="/docs/performance">The benchmarks in full</a></div>',
		'<div class="table"><table><thead><tr><th></th><th class="lua">Lua</th><th>Rust</th><th>cgull</th><th>TinyGo</th><th>JS</th></tr></thead><tbody>',
		table.concat(rows),
		'</tbody></table></div></section>',
	})
end

local START = [[
<section class="start wrap">
	<div><h2>Get started</h2><p><code>init</code> writes a wrangler config, <code>src/main.lua</code>, a test, and settings for the Lua language server.</p></div>
	<pre><code><span class="c">$</span> npm install -D workers-lua wrangler
<span class="c">$</span> npx workers-lua init
<span class="c">$</span> npx workers-lua test
<span class="c">$</span> npx wrangler dev</code></pre>
</section>]]

local M = {}

function M.page(origin)
	local body = table.concat({
		'<main>',
		'<section class="hero wrap"><div class="pitch">',
		'<h1>Write Cloudflare Workers in Lua.</h1>',
		'<p class="lede">workers-lua runs Lua 5.5 on Cloudflare Workers, compiled to WebAssembly. ',
		'Your Lua calls the Workers API directly, and waits on its promises without callbacks.</p>',
		'<div class="actions"><a class="button" href="/docs/getting-started">Get started</a>',
		'<code class="command">npx workers-lua init</code></div></div>',
		'<div class="window"><div class="bar">src/main.lua</div>',
		'<pre><code>',
		highlight.lua(SAMPLE),
		'</code></pre></div></section>',
		FEATURES,
		benchmarks(),
		START,
		'</main>',
	})
	return layout.page({ body = body, class = 'home', origin = origin, path = '/' })
end

return M
