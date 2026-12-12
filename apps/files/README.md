# files

Cloudflare Worker for `docxcorp.us/documents/<id>.docx`. It serves each document from the `docx-corpus` R2 bucket through a binding, and counts anonymous downloads so the daily limit for anonymous clients can be chosen from real data. It doesn't block anything yet.

## Serving

`<id>` must be 64 lowercase hex characters; anything else under `documents/` is a 404 without an R2 read. Responses match what the bucket's custom domain returned before the Worker took the route:

- `Content-Type` from the object's metadata, `ETag`, `Last-Modified`, `Accept-Ranges: bytes`, `Cache-Control: max-age=14400`, `Vary: Origin` and `X-Robots-Tag: noindex`.
- Single byte ranges (`bytes=a-b`, `bytes=a-`, `bytes=-n`) return 206 with `Content-Range`; a range past the end returns 416; a stale `If-Range` returns the whole file. Malformed and multi-part ranges return the whole file.
- `If-None-Match` and `If-Modified-Since` return 304; a failed `If-Match` or `If-Unmodified-Since` returns 412.
- CORS for `https://docxcorp.us`, `https://www.docxcorp.us` and `http://localhost:3000`, for `GET` and `HEAD`, as the bucket's CORS policy allows.

Two deliberate differences: a missing object returns a plain-text 404 instead of R2's HTML page, and methods other than `GET`, `HEAD` and `OPTIONS` return 405 instead of 401.

## Metering

A download is a `GET` that returns the file from its first byte: a 200, or a 206 whose range starts at 0. `HEAD`, 304, 412, 416, 404 and resumed ranges aren't counted, so `wget -c` and parallel range downloaders count one file once.

- **Client.** The `CF-Connecting-IP` address, with IPv6 cut to its /64. The Worker hashes it with HMAC-SHA256 under a daily key, `HMAC(METER_SECRET, <UTC date>)`. Raw IPs are never stored or logged, and hashes from different days can't be linked.
- **Storage.** 16 `UsageCounter` Durable Objects with SQLite storage, each holding the clients whose hash falls in its shard, so each client's daily count is strongly consistent. Recording runs in `ctx.waitUntil` after the response, and a metering error is logged and dropped, so it never delays or fails a download.
- **Retention.** Each object's alarm runs at 00:05 UTC. It replaces the previous day's per-client rows with that day's aggregates, so hashed client rows last until 00:05 UTC the next day, and deletes aggregates older than 30 days.

## Usage report

```bash
curl -H "Authorization: Bearer $USAGE_TOKEN" https://docxcorp.us/documents/usage
```

It returns one entry per UTC day for the last 30 days, newest first: total downloads, distinct clients, and, for each limit of 10, 50, 100, 500, 1000 and 5000, how many clients went over it (`clients_over`) and how many downloads went over it (`downloads_over`, the downloads that limit would have refused). `client_kinds` splits downloads by User-Agent into `browser`, `curl-wget`, `python`, `node` (including Bun and Deno) and `other`, which includes bots. The report has no IPs, hashes or per-client rows. Without the token, the endpoint returns 401.

## Secrets

| Name | Use |
|---|---|
| `METER_SECRET` | Key for the daily client hash. Without it nothing is counted, but files are still served. Rotate it just after 00:00 UTC: rows hashed under the old key stay in the day's report, so a client that downloads before and after a mid-day rotation counts as two clients that day. |
| `USAGE_TOKEN` | Bearer token for the usage report. |

Both are in the `deploy` profile of [`secretspec.toml`](../../secretspec.toml). keypin publishes them to GitHub Actions and the Worker, and [`deploy-files.yml`](../../.github/workflows/deploy-files.yml) uploads them again on each deploy.

## Development

```bash
bun test
bun run typecheck
bunx wrangler dev --local --var METER_SECRET:dev --var USAGE_TOKEN:dev
```

Put a file in the local bucket with `bunx wrangler r2 object put docx-corpus/documents/<id>.docx --file <path> --local`.
