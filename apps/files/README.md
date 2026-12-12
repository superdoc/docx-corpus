# files

Cloudflare Worker for `docxcorp.us/documents/<id>.docx` and `docxcorp.us/keys/api/*`. It serves each document from the `docx-corpus` R2 bucket through a binding, counts anonymous downloads per client, counts keyed downloads per key, and issues the free download keys that [docxcorp.us/keys](https://docxcorp.us/keys) hands out. Anonymous clients get 100 files per UTC day; a key lifts the limit.

## Serving

`<id>` must be 64 lowercase hex characters; anything else under `documents/` is a 404 without an R2 read. Responses match what the bucket's custom domain returned before the Worker took the route:

- `Content-Type` from the object's metadata, `ETag`, `Last-Modified`, `Accept-Ranges: bytes`, `Cache-Control: max-age=14400`, `Vary: Origin` and `X-Robots-Tag: noindex`.
- Single byte ranges (`bytes=a-b`, `bytes=a-`, `bytes=-n`) return 206 with `Content-Range`; a range past the end returns 416; a stale `If-Range` returns the whole file. Malformed and multi-part ranges return the whole file.
- `If-None-Match` and `If-Modified-Since` return 304; a failed `If-Match` or `If-Unmodified-Since` returns 412.
- CORS for `https://docxcorp.us`, `https://www.docxcorp.us` and `http://localhost:3000`, for `GET` and `HEAD`, as the bucket's CORS policy allows.

Three deliberate differences: a missing object returns a plain-text 404 instead of R2's HTML page, methods other than `GET`, `HEAD` and `OPTIONS` return 405 instead of 401, and the file comes with `Content-Disposition: attachment; filename="<id>.docx"`, so `wget --content-disposition` names a file from a signed URL `<id>.docx` instead of keeping the query string.

## Metering

An anonymous download is counted when the request arrives, before the bucket is read: every `GET` without a key, whatever it returns, so a 304, 412, 416 or 404 counts too. Ranges count as well, because a .docx always starts with the same byte and a range from byte 1 is the whole file. So resuming with `wget -c` costs one more, and a parallel range downloader costs one per part; a key avoids both. `HEAD` doesn't count, and a stale `If-Range` that turns a range into the whole file counts once.

- **Limit.** When the count passes `ANON_DAILY_LIMIT` (a `[vars]` entry in [`wrangler.toml`](wrangler.toml), 100 by default), the request gets a 429 without reading the bucket. Its `Retry-After` is the seconds until 00:00 UTC, and its plain-text body says what happened, that a free key at docxcorp.us/keys lifts the limit, and how to send one. Refused requests keep counting. If the meter fails, the file is served and the error is logged.
- **Client.** The `CF-Connecting-IP` address, with IPv6 cut to its /64. The Worker hashes it with HMAC-SHA256 under a daily key, `HMAC(METER_SECRET, <UTC date>)`. Raw IPs are never stored or logged, and hashes from different days can't be linked.
- **Storage.** 16 `UsageCounter` Durable Objects with SQLite storage, each holding the clients whose hash falls in its shard, so each client's daily count is strongly consistent. The download waits for the count, which is one Durable Object call.
- **Retention.** Each object's alarm runs at 00:05 UTC. It replaces the previous day's per-client rows with that day's aggregates, so hashed client rows last until 00:05 UTC the next day, and deletes aggregates older than 30 days.

## Download keys

A key is `dxc_<prefix>_<secret>`: a 12-hex-digit prefix and 48 hex digits of secret. Postgres stores its SHA-256 and prefix, never the key (`download_keys`, migration 016).

- **Keyed downloads.** `Authorization: Bearer <key>` on a document request. A malformed, unknown or revoked key is a 401 with a plain-text body that says how to get a new one. Other `Authorization` schemes are ignored.
- **Signed URLs.** `GET api.docxcorp.us/manifest` with a valid key lists URLs with `?exp=<unix>&kid=<prefix>&sig=<signature>`, valid for 7 days. `sig` is the first 16 bytes of HMAC-SHA256 over the document path, `exp` and `kid` under `URL_SIGNING_SECRET`, base64url-encoded ([`packages/shared/download-keys.ts`](../../packages/shared/download-keys.ts)). A tampered or expired URL is a 401 that says how to get a fresh manifest; a URL whose key is revoked is a 401 like a revoked key.
- **Validation.** Each isolate caches key lookups (by hash, and by prefix for signed URLs) for 60 seconds, so a download doesn't wait on Postgres and a revoked key stops working within about a minute. When Postgres can't be reached, a cached answer is used for up to an hour; with none, the request is served as an anonymous download, counted toward the anonymous limit, and the error is logged.
- **Counting.** Keyed and signed downloads count against the key and never against the anonymous meter, and only downloads that return the file from its first byte count: a 200, or a 206 whose range starts at 0. A keyed download never waits for its count. Each key has a `KeyCounter` Durable Object that keeps its daily counts in SQLite and writes their running totals to `download_key_usage` at most every 5 minutes, along with `download_keys.last_used_on`. Writing a total is idempotent, and a failed write is retried 5 minutes later.
- **Keys API.** `docxcorp.us/keys/api/*` serves the keys page. It takes the Clerk session token as a Bearer token and verifies it with `@clerk/backend` for `https://docxcorp.us` and `https://www.docxcorp.us`, and also for `http://localhost:4321` when the publishable key is a development instance's `pk_test_`; cookies are ignored. `GET /keys/api/account` returns the account and its keys (prefix only), `PUT /keys/api/account` saves the answers (the email comes from Clerk), `POST /keys/api/keys` creates a key and returns it once, and `DELETE /keys/api/keys/<prefix>` revokes one. An account has at most 5 active keys.

Keys, signatures, raw IPs and Clerk tokens are never logged. `bun run corpus accounts` lists the accounts, their answers and their downloads.

## Usage report

```bash
curl -H "Authorization: Bearer $USAGE_TOKEN" https://docxcorp.us/documents/usage
```

It returns one entry per UTC day for the last 30 days, newest first, for anonymous downloads only: total downloads (every counted request, refused ones included), distinct clients, and, for each limit of 10, 50, 100, 500, 1000 and 5000, how many clients went over it (`clients_over`) and how many downloads went over it (`downloads_over`, the downloads that limit refuses or would refuse). `client_kinds` splits downloads by User-Agent into `browser`, `curl-wget`, `python`, `node` (including Bun and Deno) and `other`, which includes bots. The report has no IPs, hashes or per-client rows. Without the token, the endpoint returns 401.

## Secrets

| Name | Use |
|---|---|
| `METER_SECRET` | Key for the daily client hash. Without it nothing is counted or limited, but files are still served. Rotate it just after 00:00 UTC: rows hashed under the old key stay in the day's report, so a client that downloads before and after a mid-day rotation counts as two clients that day and gets a fresh limit for the rest of it. |
| `USAGE_TOKEN` | Bearer token for the usage report. |
| `FILES_DATABASE_URL` | Postgres as `docx_corpus_files_a` or `docx_corpus_files_b`, the login members of `docx_corpus_files`, which [`db/worker-roles.sql`](../../db/worker-roles.sql) sets up. Without it, keys can't be issued and keyed downloads are served as anonymous ones, which count toward the anonymous limit. |
| `URL_SIGNING_SECRET` | HMAC key for signed URLs, shared with the API Worker. Rotating it ends every signed manifest at once. |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` | The Clerk production instance for docxcorp.us, or its development instance locally. Without them, the keys API returns 503. |

All are in the `deploy` profile of [`secretspec.toml`](../../secretspec.toml). keypin publishes them to GitHub Actions and the Worker, and [`deploy-files.yml`](../../.github/workflows/deploy-files.yml) uploads them again on each deploy.

## Development

```bash
bun test
bun run typecheck
bun run dev:files   # From the repo root: wrangler dev on localhost:8788 with the development profile's keys
```

`wrangler dev` passes a Worker the environment variables named in `[secrets] required` in [`wrangler.toml`](wrangler.toml), and ignores them while a `.dev.vars` file exists, so don't make one. See [CONTRIBUTING.md](../../CONTRIBUTING.md#run-the-site-and-workers-locally).

Put a file in the local bucket with `bunx wrangler r2 object put docx-corpus/documents/<id>.docx --file <path> --local`.
