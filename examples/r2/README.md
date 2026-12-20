# r2

A file store on [R2](https://developers.cloudflare.com/r2/).

It shows:

- uploads streamed from the request body into the bucket, keeping the request's content type and custom metadata
- downloads with `writeHttpMetadata` and the object's etag
- `Range` requests answered with 206, and `If-None-Match` answered with 304, by passing the request's headers to `get`
- `list` with a prefix and the metadata it includes, and `delete`

```sh
npm install
npx wrangler dev
curl -X PUT localhost:8787/files/hello.txt -H 'content-type: text/plain' --data-binary 'Hello from R2'
curl localhost:8787/files/hello.txt
curl localhost:8787/files/hello.txt -H 'range: bytes=0-4'
curl 'localhost:8787/files?prefix=hello'
```

Tests: [test/examples/r2.test.ts](../../test/examples/r2.test.ts).
