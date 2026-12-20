-- A blog's posts in D1: prepared statements with bound parameters, batches, and constraint errors as HTTP statuses
local js = require('js')
local worker = require('worker')
local Router = require('worker.router')

local Response = worker.Response
local router = Router.new()

local function jsonError(message, status)
	return Response.json({ error = message }, { status = status })
end

-- GET /posts?limit=10 lists the newest posts
router:get('/posts', function(_, route)
	local limit = math.min(tonumber(route.query.limit) or 10, 100)
	local result = route.env.DB:prepare('SELECT slug, title, created_at FROM posts ORDER BY id DESC LIMIT ?'):bind(limit):all()
	-- results is a JavaScript array of row objects, which goes back into the JSON as it is
	return Response.json({ posts = result.results })
end)

router:get('/posts/:slug', function(_, route)
	local db = route.env.DB
	local post = db:prepare('SELECT id, slug, title, body, created_at FROM posts WHERE slug = ?'):bind(route.params.slug):first()
	if not post then
		return jsonError('Post not found', 404)
	end
	-- raw() returns each row as an array of its columns, here a single name
	local rows = db:prepare('SELECT name FROM tags WHERE post_id = ? ORDER BY name'):bind(post.id):raw()
	local tags = js.array()
	for _, row in ipairs(rows) do
		tags[#tags + 1] = row[1]
	end
	return Response.json({ slug = post.slug, title = post.title, body = post.body, created_at = post.created_at, tags = tags })
end)

router:post('/posts', function(request, route)
	local input = request:json()
	if type(input.slug) ~= 'string' or type(input.title) ~= 'string' or type(input.body) ~= 'string' then
		return jsonError('slug, title and body are required', 422)
	end
	local db = route.env.DB
	local ok, post = pcall(function()
		return db:prepare('INSERT INTO posts (slug, title, body) VALUES (?, ?, ?) RETURNING id')
			:bind(input.slug, input.title, input.body)
			:first()
	end)
	if not ok then
		if tostring(post):find('UNIQUE constraint failed', 1, true) then
			return jsonError('A post with that slug already exists', 409)
		end
		error(post, 0)
	end
	-- a batch runs its statements in one transaction
	local statements = {}
	for _, tag in ipairs(input.tags or {}) do
		statements[#statements + 1] = db:prepare('INSERT OR IGNORE INTO tags (post_id, name) VALUES (?, ?)'):bind(post.id, tag)
	end
	if #statements > 0 then
		db:batch(statements)
	end
	return Response.json({ slug = input.slug }, { status = 201, headers = { location = '/posts/' .. input.slug } })
end)

router:delete('/posts/:slug', function(_, route)
	local result = route.env.DB:prepare('DELETE FROM posts WHERE slug = ?'):bind(route.params.slug):run()
	if result.meta.changes == 0 then
		return jsonError('Post not found', 404)
	end
	return Response.new(nil, { status = 204 })
end)

-- GET /tags/:name lists the posts with a tag, joining the two tables
router:get('/tags/:name', function(_, route)
	local result = route.env.DB
		:prepare('SELECT p.slug, p.title FROM posts p JOIN tags t ON t.post_id = p.id WHERE t.name = ? ORDER BY p.id')
		:bind(route.params.name)
		:all()
	return Response.json({ tag = route.params.name, posts = result.results })
end)

router:get('/stats', function(_, route)
	-- first('count') returns just that column of the first row
	local posts = route.env.DB:prepare('SELECT COUNT(*) AS count FROM posts'):first('count')
	local tags = route.env.DB:prepare('SELECT COUNT(DISTINCT name) AS count FROM tags'):first('count')
	return Response.json({ posts = posts, tags = tags })
end)

return router
