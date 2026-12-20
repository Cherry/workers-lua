# rpc-client

A Worker that calls [rpc-server](../rpc-server) through service bindings, after the workers-rs `rpc-client` example. Calls on a binding read as ordinary Lua calls, since each call's promise is waited on for you.

It shows:

- calling the server's default entrypoint (`SERVER`) and its named `Calculator` entrypoint (`CALCULATOR`)
- passing tables as arguments and reading the tables that come back
- catching an error the server raised with `pcall`
- passing a Lua function for the server to call back

```sh
npm install
(cd ../rpc-server && npm install && npx workers-lua build)
npx wrangler dev -c wrangler.jsonc -c ../rpc-server/wrangler.jsonc
curl localhost:8787/add/1/2
curl -X POST localhost:8787/stats -d '[3,1,4,1,5]'
curl localhost:8787/squares/5
```

Tests: [test/examples/rpc.test.ts](../../test/examples/rpc.test.ts).
