# static-assets

A single-page app served from [static assets](https://developers.cloudflare.com/workers/static-assets/), with its API in Lua.

It shows:

- files in `public/` served without running the Worker, with headers from `public/_headers`
- `run_worker_first` for `/api/*`, so the Worker answers there even where a file matches
- `not_found_handling: "single-page-application"`, serving `index.html` for client-side routes
- the Worker reading an asset itself through the `ASSETS` binding

```sh
npm install
npx wrangler dev
curl localhost:8787/
curl 'localhost:8787/api/products?q=mug'
```

Tests: [test/examples/static-assets.test.ts](../../test/examples/static-assets.test.ts).
