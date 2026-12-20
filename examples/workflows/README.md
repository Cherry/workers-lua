# workflows

An order taken to payment by a [Workflow](https://developers.cloudflare.com/workflows/): priced, held for approval when it is large, then charged.

It shows:

- a `worker.WorkflowEntrypoint()` class, exported from the main module
- `step:do_`, with and without a retry config (`do` is a Lua keyword, so it has an underscore)
- `step:sleep`, and `step:waitForEvent` to stop until a request sends the instance an event
- `create`, `get`, `status` and `sendEvent` on the binding, from a fetch handler

```sh
npm install
npx wrangler dev
curl -X POST localhost:8787/orders -d '{"items":[{"price":20,"quantity":2}]}'
curl -X POST localhost:8787/orders -d '{"items":[{"price":80,"quantity":2}]}'
curl localhost:8787/orders/<id>
curl -X POST localhost:8787/orders/<id>/approve -d 'ada'
```

The first order completes by itself. The second costs more than 100, so it waits for the approval.

Tests: [test/examples/workflows.test.ts](../../test/examples/workflows.test.ts).
