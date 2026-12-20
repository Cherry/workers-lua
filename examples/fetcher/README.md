# fetcher

Outbound `fetch()`, after the workers-rs `fetcher` example, which looks up Pokémon in the [PokéAPI](https://pokeapi.co).

It shows:

- fetching JSON and reading it like a table, and passing an upstream 404 on
- two requests at once with `worker.all`
- streaming a binary body from an upstream to the client, copying the response to change its headers
- posting JSON with custom headers to a webhook

```sh
npm install
npx wrangler dev
curl localhost:8787/pokemon/pikachu
curl localhost:8787/compare/pikachu/onix
curl localhost:8787/sprite/pikachu -o pikachu.png
```

Tests: [test/examples/fetcher.test.ts](../../test/examples/fetcher.test.ts), with the internet mocked by Miniflare's `outboundService`.
