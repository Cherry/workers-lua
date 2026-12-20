# rpc-server

A Worker whose functions other Workers call by RPC, after the workers-rs `rpc-server` example. [rpc-client](../rpc-client) calls it.

It shows:

- RPC methods of the default entrypoint: functions in the main module's table besides the handlers
- a named `WorkerEntrypoint`, `Calculator`, with methods that take and return numbers and tables
- an error raised in a method, which the caller receives as an exception
- calling back a function the caller passed

Deploy it before the client, which binds to it by name:

```sh
npm install
npx wrangler deploy
```

To run both locally, start them together from the client's folder (see [rpc-client](../rpc-client)).

Tests: [test/examples/rpc.test.ts](../../test/examples/rpc.test.ts).
