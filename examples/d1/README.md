# d1

A blog's posts and tags in [D1](https://developers.cloudflare.com/d1/).

It shows:

- prepared statements with bound parameters, and `first`, `all`, `raw` and `run`
- `batch`, which runs several statements in one transaction
- a join, and `first('count')` to read one column
- a `UNIQUE` constraint failure answered as 409, through `pcall`
- the schema kept as migrations in `migrations/`

```sh
npm install
npx wrangler d1 migrations apply blog --local
npx wrangler dev
curl -X POST localhost:8787/posts -d '{"slug":"hello","title":"Hello","body":"From Lua","tags":["lua"]}'
curl localhost:8787/posts/hello
curl localhost:8787/tags/lua
```

`wrangler deploy` creates the database the first time; then apply the migrations with `--remote`.

Tests: `npm test` runs [test/posts.test.lua](test/posts.test.lua) with `workers-lua test`, which applies the migrations to its local database first. [test/examples/d1.test.ts](../../test/examples/d1.test.ts) tests more.
