# queue

A [Queue](https://developers.cloudflare.com/queues/) producer and consumer in one Worker, after the workers-rs `queue` example.

It shows:

- `send` and `sendBatch` from a fetch handler
- a `queue` handler that works through a batch, acknowledging each message that succeeds and retrying only the ones that fail
- `message.attempts`, to see how many times a message has been delivered

```sh
npm install
npx wrangler dev
curl -X POST localhost:8787/jobs -d '{"id":"a","text":"hello"}'
curl -X POST localhost:8787/jobs -d '{"id":"b","text":"flaky","failTimes":2}'
curl localhost:8787/results/b
```

Tests: [test/examples/queue.test.ts](../../test/examples/queue.test.ts).
