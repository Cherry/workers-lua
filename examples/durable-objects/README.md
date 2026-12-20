# durable-objects

Chat rooms as [Durable Objects](https://developers.cloudflare.com/durable-objects/), one object per room name, written in Lua.

It shows:

- a Durable Object class in its own module (`src/room.lua`), exported from the main module
- SQLite storage with `ctx.storage.sql`
- WebSockets with the [Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/): `acceptWebSocket`, `webSocketMessage`, `webSocketClose`, attachments that survive hibernation, and an automatic ping/pong reply
- an alarm that clears a room's history later, even with no request arriving
- calling the object both by `fetch` (for the WebSocket upgrade) and by RPC (for everything else)

```sh
npm install
npx wrangler dev
npx wscat -c 'ws://localhost:8787/rooms/lobby/ws?name=ada'
curl -X POST localhost:8787/rooms/lobby/messages -d '{"author":"bot","text":"hi"}'
curl localhost:8787/rooms/lobby/messages
```

Tests: [test/examples/durable-objects.test.ts](../../test/examples/durable-objects.test.ts).
