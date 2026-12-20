# tcp-socket

TCP sockets both ways, after the workers-rs `tcp-socket` example.

It shows:

- `connect()` from `cloudflare:sockets` to a TCP server, sending a request body to it and streaming its reply back to the client
- a line-based exchange: writing a line and reading until a newline
- a `connect` handler that answers TCP connections made to the Worker on the port in `wrangler.jsonc`

```sh
npm install
npx wrangler dev
curl -X POST localhost:8787/echo -d 'Hello over TCP'
nc localhost 5555
```

`ECHO_HOST` and `ECHO_PORT` point at a public echo server; change them to your own.

Tests: [test/examples/tcp-socket.test.ts](../../test/examples/tcp-socket.test.ts), against an echo server the test starts.
