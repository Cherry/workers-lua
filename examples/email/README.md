# email

[Email Workers](https://developers.cloudflare.com/email-routing/email-workers/), after the workers-rs `receive-email` and `send-email` examples.

It shows:

- an `email` handler that rejects mail from blocked domains or over a size limit with `setReject`
- an automatic reply to support requests with `message:reply`, and forwarding with `message:forward`
- sending new mail through a `send_email` binding, which only allows the addresses in `wrangler.jsonc`

```sh
npm install
npx wrangler dev
curl -X POST localhost:8787/send -d '{"to":"ada@example.com","subject":"Hi","text":"Hello from Lua"}'
curl -X POST 'localhost:8787/cdn-cgi/local/email?from=ada@example.com&to=support@example.com' --data-binary @message.eml
```

The second request delivers a raw message (with `From`, `To`, `Subject` and `Message-ID` headers) to the email handler.

Tests: [test/examples/email.test.ts](../../test/examples/email.test.ts).
