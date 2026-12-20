-- HTMLRewriter from Lua: a page changed as it streams through, without holding the whole of it in memory
local js = require('js')
local worker = require('worker')

local PAGE = [[<!doctype html>
<html>
<head><title>Draft</title></head>
<body>
<h1>Lua on Workers</h1>
<p>Read the <a href="/docs">docs</a>, or the <a href="https://www.lua.org/manual/5.5/">Lua manual</a>.</p>
<img src="/moon.png" alt="The moon">
<div data-include="banner"></div>
<script src="/tracker.js"></script>
<!-- remember to remove this -->
</body>
</html>
]]

-- Handlers are tables of functions, named as in JavaScript: element, text and comments for a selector
local links = {
	element = function(element)
		local href = element:getAttribute('href')
		if href:match('^https?://') then
			element:setAttribute('target', '_blank')
			element:setAttribute('rel', 'noopener')
		end
	end,
}

-- A handler may wait, here on KV, and the page streams on once it returns
local function includes(env)
	return {
		element = function(element)
			local snippet = env.SNIPPETS:get(element:getAttribute('data-include'))
			if snippet then
				element:replace(snippet, { html = true })
			else
				element:remove()
			end
		end,
	}
end

-- Text arrives in chunks that may end in the middle of a word, so it is put together before it is counted
local function counter()
	local chunks = {}
	return {
		text = function(chunk)
			chunks[#chunks + 1] = chunk.text
		end,
	}, function()
		local words = 0
		for _ in table.concat(chunks):gmatch('%S+') do
			words = words + 1
		end
		return words
	end
end

---@type worker.Handlers
local handlers = {
	fetch = function(_, env)
		local paragraphs, words = counter()
		---@type HTMLRewriter
		local rewriter = js.new(js.global.HTMLRewriter)
		rewriter:on('a[href]', links)
		rewriter:on('img:not([loading])', {
			element = function(element)
				element:setAttribute('loading', 'lazy')
			end,
		})
		rewriter:on('title', {
			element = function(element)
				element:setInnerContent('Lua on Workers')
			end,
		})
		rewriter:on('script[src*="tracker"]', {
			element = function(element)
				element:remove()
			end,
		})
		rewriter:on('[data-include]', includes(env))
		rewriter:on('p', paragraphs)
		rewriter:onDocument({
			comments = function(comment)
				comment:remove()
			end,
			-- end is a Lua keyword, so the key is written as a string
			['end'] = function(document)
				document:append('<!-- ' .. words() .. ' words in paragraphs -->', { html = true })
			end,
		})
		return rewriter:transform(worker.Response.html(PAGE))
	end,
}

return handlers
