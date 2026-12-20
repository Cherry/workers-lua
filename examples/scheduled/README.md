# scheduled

[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/): an uptime check every five minutes, and a daily job that deletes checks older than a day.

It shows:

- a `scheduled` handler that picks its job by `controller.cron`
- `controller.scheduledTime`, used to name and prune records
- listing KV keys a page at a time with a cursor
- a fetch handler that reports what the scheduled runs recorded

```sh
npm install
npx wrangler dev
curl 'localhost:8787/cdn-cgi/local/scheduled?cron=*/5+*+*+*+*'
curl localhost:8787/
```

Tests: [test/examples/scheduled.test.ts](../../test/examples/scheduled.test.ts).
