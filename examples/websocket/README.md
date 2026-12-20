# websocket

WebSockets in a plain Worker, without a Durable Object.

It shows:

- checking for an upgrade and answering it with `Response.websocket`
- answering text, JSON and binary messages (with `binaryType` set to `arraybuffer`)
- closing with a code and reason
- sending on a timer after the response, kept alive with `ctx:waitUntil`

A socket accepted by a Worker lasts as long as its connection, and isn't shared between requests. For rooms, broadcasts or hibernation, see [durable-objects](../durable-objects).

```sh
npm install
npx wrangler dev
npx wscat -c ws://localhost:8787/ws
npx wscat -c 'ws://localhost:8787/ticks?count=5&interval=500'
```

Tests: [test/examples/websocket.test.ts](../../test/examples/websocket.test.ts).
