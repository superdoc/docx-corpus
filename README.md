<p align="center">
  <img src="https://docxcorp.us/apple-touch-icon.png" width="80" height="80" alt="docx-corpus">
</p>

<h1 align="center">docx-corpus</h1>

<p align="center">
  736K+ real Word documents from the public web, classified and open.
  <br>
  Built by <a href="https://superdoc.dev">SuperDoc</a> · <a href="https://docxcorp.us">docxcorp.us</a> · <a href="https://huggingface.co/datasets/superdoc-dev/docx-corpus">Hugging Face</a> · <a href="https://api.docxcorp.us/stats">API</a>
</p>

<p align="center">
  <a href="https://github.com/superdoc/docx-corpus/releases"><img src="https://img.shields.io/github/v/release/superdoc/docx-corpus?filter=cdx-filter-v*&label=cdx-filter" alt="CDX Filter"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/code-MIT-yellow.svg" alt="Code license: MIT"></a>
  <a href="https://opendatacommons.org/licenses/by/1-0/"><img src="https://img.shields.io/badge/data-ODC--BY_1.0-blue.svg" alt="Data license: ODC-BY 1.0"></a>
</p>

> [!IMPORTANT]
> Files downloaded before 2026-06-12 can end with 4 extra bytes after the ZIP data, which makes Word for Mac report unreadable content ([#8](https://github.com/superdoc/docx-corpus/issues/8)). The served files were repaired on that date, at the same URL and under the same `id`. To check copies downloaded before then, run `python3 scripts/fix_trailing_warc_bytes.py <file-or-directory>`; add `--in-place` to repair them. A repaired file's SHA-256 differs from its `id`; compare downloads with the `sha256` field in the API and the Hugging Face dataset.

## Get the data

```bash
# Corpus stats
curl https://api.docxcorp.us/stats

# Find documents by type, topic, language, and minimum confidence
curl "https://api.docxcorp.us/documents?type=legal&lang=en&min_confidence=0.8"

# Download a filtered set with your free key from https://docxcorp.us/keys
export DOCXCORPUS_KEY=dxc_...
curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest?type=legal&lang=en" -o manifest.txt
wget --content-disposition -i manifest.txt -P ./corpus/
```

Metadata, the API and the [Hugging Face dataset](https://huggingface.co/datasets/superdoc-dev/docx-corpus) are open. Without a key, each client can make 100 `.docx` download requests per UTC day, where a client is an IPv4 address or an IPv6 /64. Every `GET` counts, including failed and partial (range) requests, and requests past the limit return 429 until 00:00 UTC. A [free key](https://docxcorp.us/keys) lifts the limit: send it as `Authorization: Bearer $DOCXCORPUS_KEY`, or fetch the manifest with it, which signs each URL for 7 days so `wget -i` needs no header.

## Pipeline

```
Common Crawl → cdx-filter → scrape → extract → classify → export
```

1. **cdx-filter**: an AWS Lambda finds `.docx` URLs in Common Crawl's indexes.
2. **scrape**: downloads each file, validates it, deduplicates it, and stores it in R2.
3. **extract**: extracts text with Docling and detects the language with lingua.
4. **classify**: labels type and topic with fine-tuned XLM-RoBERTa models.
5. **export**: publishes the metadata to Hugging Face as Parquet.

## Quick start

Requires [Bun](https://bun.sh) and Docker.

```bash
bun install
cp .env.example .env
docker compose up -d       # Local Postgres and its Neon HTTP proxy
bun run corpus status      # Pipeline stats
```

## Commands

```bash
bun run corpus cdx-filter --latest 1      # Filter the newest crawl not yet filtered
bun run corpus crawls                     # List filtered crawls in R2
bun run corpus scrape --crawl 3           # Scrape the latest 3 crawls
bun run corpus scrape --retry-failed      # Retry failed URLs in the latest crawl
bun run corpus scrape --fetch lambda      # Download through the cc-fetch Lambda
bun run corpus extract                    # Extract text from pending documents
bun run corpus classify                   # Classify pending documents
bun run corpus classify --modal           # Classify on Modal GPUs
bun run corpus export --push              # Push to Hugging Face
bun run corpus status                     # Show pipeline stats
bun run corpus takedown --url <url> --reason "Owner request"   # Dry run a removal; --delete applies it
bun run corpus db migrate                 # List pending migrations; --apply runs them
bun run corpus accounts                   # Download key sign-ups, their answers and downloads
```

Run `bun run corpus <command> --help` for every option.

### Scrape through the Lambda

`data.commoncrawl.org` throttles scrapes with 503s and 403 blocks. With `--fetch lambda`, the CLI sends records in batches of 50 to the [cc-fetch Lambda](apps/cc-fetch/README.md), which reads them from Common Crawl's S3 bucket in `us-east-1`, validates them, and stages new documents in R2 under `incoming/`. The CLI still picks the URLs, deduplicates, and writes every row, then moves each accepted document into `documents/`. A scrape that stops midway can leave files in `incoming/`; they are never served, and the [cc-fetch README](apps/cc-fetch/README.md) says how to clean them up. `--retry-failed` works the same way:

```bash
secretspec run --profile production -- bun run corpus scrape --crawl CC-MAIN-2026-12 --fetch lambda
secretspec run --profile production -- bun run corpus scrape --crawl CC-MAIN-2026-12 --fetch lambda --retry-failed
```

Your AWS credentials need `lambda:InvokeFunction` on `arn:aws:lambda:us-east-1:<account>:function:cc-fetch`. `--lambda-concurrency` (default 10) sets how many batches run at once.

Reading from S3 inside `us-east-1` is free, but each document uploaded to R2 leaves AWS at about $0.09/GB. At about 0.5 MB per docx, 100,000 new documents are about 50 GB, or $4.50, plus a little Lambda time. Documents already in R2 are not uploaded again.

## Configuration

Plain settings go in `.env` (see [`.env.example`](.env.example)). Secrets are declared in [`secretspec.toml`](secretspec.toml) and kept in the `docx-corpus` 1Password vault, never in `.env`. If that vault isn't in your default 1Password account, set `OP_ACCOUNT` to the account's sign-in address so secretspec and keypin look there. `corpus` needs no secrets locally: `.env` points `DATABASE_URL` at the docker compose Postgres. Each profile is a separate set of keys:

| Profile | Used by | Keys |
|---|---|---|
| `production` | Running `corpus` against production from your machine | `DATABASE_URL` (read-write), `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| `deploy` | GitHub Actions, including the site build, and the `docx-corpus-api` and `docx-corpus-files` Workers | `DATABASE_URL` (a [`docx_corpus_api` member](#database-roles)), `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `METER_SECRET`, `USAGE_TOKEN`, `FILES_DATABASE_URL` (a `docx_corpus_files` member), `URL_SIGNING_SECRET`, `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` |
| `development` | [Running the site and the Workers on your machine](#run-the-site-and-workers-locally) | `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` of the Clerk development instance, `METER_SECRET`, `USAGE_TOKEN`, `URL_SIGNING_SECRET`; `DATABASE_URL` and `FILES_DATABASE_URL` default to the docker compose Postgres |

```bash
bun run corpus status                                          # Local, with .env
secretspec run --profile production -- bun run corpus status   # Production
```

`scrape`, `crawls` and `cdx-filter` need the R2 keys. Without them, `extract` uses `STORAGE_PATH` (default `./corpus`). `cdx-filter` and `scrape --fetch lambda` invoke their Lambdas with the `docx-corpus-operator` access key in the `production` profile, which may invoke, deploy and update only `cdx-filter` and `cc-fetch`. The AWS SDK prefers `AWS_PROFILE` over that key, so leave it unset in your shell and `.env` to use the key, or set it to use a profile of your own instead, and `ml/label.py` needs `ANTHROPIC_API_KEY` in your shell.

[keypin](https://github.com/caiopizzol/keypin) copies the `deploy` keys from the vault to GitHub Actions and the Workers, and makes a new one when it's due:

```bash
keypin check                                       # What's missing or unpublished
keypin status                                      # When each key is due
keypin publish --all --profile deploy              # After saving a key with secretspec set
keypin rotate CLOUDFLARE_API_TOKEN --profile deploy
keypin rotate METER_SECRET --profile deploy
keypin rotate USAGE_TOKEN --profile deploy
keypin rotate URL_SIGNING_SECRET --profile deploy
keypin rotate DATABASE_URL --profile deploy
keypin rotate FILES_DATABASE_URL --profile deploy
```

`METER_SECRET`, `USAGE_TOKEN` and `URL_SIGNING_SECRET` have a `random` issuer, so `keypin rotate <KEY> --profile deploy` makes each new value, saves it to the vault and publishes it. It doesn't make the first value: it stops with `no such item`. Create the first value with secretspec, then rotate it to record the rotated date and publish:

```bash
for key in METER_SECRET USAGE_TOKEN URL_SIGNING_SECRET; do
  openssl rand -base64 32 | tr -d '\n' | secretspec set "$key" --from-file - --profile deploy
  keypin rotate "$key" --profile deploy
done
```

Until `docx-corpus-files` exists, its Worker destination fails: once [`deploy-files.yml`](.github/workflows/deploy-files.yml) has deployed it with the GitHub secrets, run `keypin rotate <KEY> --profile deploy` again to finish. A new `METER_SECRET` starts the day's download counts over, and a new `URL_SIGNING_SECRET` ends every signed manifest URL.

`DATABASE_URL` and `FILES_DATABASE_URL` have a Neon issuer that moves each to the other [login member](#database-roles) of its group and resets that member's password. A reset drops every open connection to the compute, including `corpus` commands running against production.

`CLERK_SECRET_KEY` has no issuer: make a new secret key for the production instance in the Clerk dashboard, save it with `secretspec set CLERK_SECRET_KEY --profile deploy`, run `keypin publish CLERK_SECRET_KEY --profile deploy`, and delete the old key in Clerk.

The R2 keys have no issuer or destination yet: make a new pair in Cloudflare, save both with `secretspec set <NAME> --profile production` and set each item's `rotated` date to today, give the pair to the [cdx-filter](apps/cdx-filter/README.md#rotate-the-r2-keys) and [cc-fetch](apps/cc-fetch/README.md#rotate-the-r2-keys) Lambdas, and revoke the old pair 15 minutes after both updates report `Successful`.

## Database roles

The site build and the two Workers connect to production as login members of two group roles that [`db/worker-roles.sql`](db/worker-roles.sql) creates and grants. `docx_corpus_api` reads documents, the served columns of `document_corrections` and download keys' hashes. `docx_corpus_files` records download accounts, keys and counts. Neither group can log in. Each has two members, `_a` and `_b`, so keypin can reset one's password while the Workers use the other. Set them up once as the database owner, with the `production` profile's read-write `DATABASE_URL`:

```bash
secretspec run --profile production -- sh -c 'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -v api_role=docx_corpus_api -v files_role=docx_corpus_files -f db/worker-roles.sql'
secretspec run --profile production -- sh -c 'psql "$DATABASE_URL"'
```

```sql
CREATE ROLE docx_corpus_api_a WITH LOGIN INHERIT IN ROLE docx_corpus_api PASSWORD '<password>';
CREATE ROLE docx_corpus_api_b WITH LOGIN INHERIT IN ROLE docx_corpus_api PASSWORD '<password>';
CREATE ROLE docx_corpus_files_a WITH LOGIN INHERIT IN ROLE docx_corpus_files PASSWORD '<password>';
CREATE ROLE docx_corpus_files_b WITH LOGIN INHERIT IN ROLE docx_corpus_files PASSWORD '<password>';
```

Use a different long random password for each, such as from `openssl rand -hex 32`. Create them with SQL, not in the Neon Console or API, which add a role to `neon_superuser` and so let it read and write every table. Run `db/worker-roles.sql` again: it fails if a member doesn't inherit its group's privileges, or if a group or a member can do more than the group's grants, through PUBLIC, its own grants, or any role it belongs to, whether it inherits that role or can only `SET ROLE` to it. Then save the `_a` members' connection strings, with `secretspec set DATABASE_URL --profile deploy` for `docx_corpus_api_a` and `secretspec set FILES_DATABASE_URL --profile deploy` for `docx_corpus_files_a`, and run `keypin publish --all --profile deploy`. Either may use the pooled `-pooler` host: the Neon issuer keeps the host and changes only the role and password. Run `db/worker-roles.sql` again after a migration adds a table either group uses. The `production` profile's `DATABASE_URL` stays the owner.

## Development

```bash
bun run lint
bun run typecheck
bun test
bun run check:python   # ruff, pyright and the Python tests; needs uv
```

The database tests in `bun test` and `bun run check:python` run only when `TEST_DATABASE_URL` is set. The TypeScript ones delete every row in `documents` and `document_corrections`, so point it at a separate database:

```bash
docker exec docx-corpus-postgres-1 createdb -U postgres docx_corpus_test 2>/dev/null || true
docker exec -i docx-corpus-postgres-1 psql -U postgres -d docx_corpus_test < db/schema.sql
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun test
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun run check:python
```

`db/schema.sql` is the production schema, and a new database needs only that file. To change the schema, add the next numbered file to `db/migrations/` and make the same change in `db/schema.sql`. `bun run corpus db migrate` lists the migrations a database hasn't run, and `--apply` runs them in order with `psql -v ON_ERROR_STOP=1`, stopping at the first failure. It records each one in `schema_migrations` with its SHA-256 and refuses to run if a recorded file has changed. A database created from `schema.sql` runs `--apply` once to record every migration, which changes nothing there; one migrated by hand records them without running them with `--baseline <last file it ran>`. `db/schema.test.ts` fails if a migration changes anything `schema.sql` doesn't already have. After migration 016, run [`db/worker-roles.sql`](db/worker-roles.sql) as the database owner (see [Database roles](#database-roles)). The migrations upgrade production only. A local database created from a `schema.sql` written before it matched production has different column types, nullability, index names, and column order that no migration changes, so recreate it from the current `schema.sql`.

Migration 015 replaces the manual reruns of migration 010. It marks existing eligible copies as duplicates and installs Postgres triggers that check copies when a correction starts being served, a document is uploaded, or a classification changes. The original download URL stays in the catalog. If only the clean copy has a classification, it stays listed until the original gets one too. As in migration 010, retirement is one-way. Editing a correction record alone cannot verify the bytes in storage or republish a retired copy.

| Path | What |
|---|---|
| `apps/cli` | The `corpus` command |
| `apps/cdx-filter` | Lambda that filters Common Crawl indexes ([deploy](apps/cdx-filter/README.md)) |
| `apps/cc-fetch` | Lambda that downloads documents from Common Crawl's S3 bucket into R2 ([deploy](apps/cc-fetch/README.md)) |
| `apps/api` | Cloudflare Worker for api.docxcorp.us |
| `apps/files` | Cloudflare Worker for docxcorp.us/documents/* and the keys API ([details](apps/files/README.md)) |
| `apps/site` | Static Astro site for docxcorp.us, served by a Cloudflare Worker with static assets |
| `packages/*` | Scraper, extractor, and shared database and storage code |
| `ml` | Classifier training and inference, and the Hugging Face export ([details](ml/README.md)) |
| `scripts` | The WARC trailing-bytes fixer for copies downloaded before 2026-06-12 |
| `db/schema.sql` | Postgres schema; `db/migrations/` brings existing databases up to it |

### Run the site and Workers locally

```bash
docker compose up -d   # Postgres, and the Neon HTTP proxy that the site and the Workers query it through
bun run dev:files      # docx-corpus-files on localhost:8788
bun run dev:api        # docx-corpus-api on localhost:8787
bun run dev:site       # The site on localhost:4321
```

Each script runs under `secretspec run --profile development`, which passes the keys from the vault. The first time, create the random keys with secretspec and rotate each with keypin to record its rotated date, since `keypin rotate` doesn't make a first value, then save the Clerk development instance's keys:

```bash
for key in METER_SECRET USAGE_TOKEN URL_SIGNING_SECRET; do
  openssl rand -base64 32 | tr -d '\n' | secretspec set "$key" --from-file - --profile development
  keypin rotate "$key" --profile development
done
secretspec set CLERK_PUBLISHABLE_KEY --profile development   # pk_test_...
secretspec set CLERK_SECRET_KEY --profile development        # sk_test_...
secretspec check --profile development
```

- `wrangler dev` gives a Worker the environment variables listed under `[secrets] required` in its `wrangler.toml`, and none of them while a `.dev.vars` file exists, so don't make one.
- `DATABASE_URL` and `FILES_DATABASE_URL` default to the docker compose Postgres as `postgres`, at `db.localtest.me`, which public DNS resolves to 127.0.0.1 and ::1. [`packages/shared/neon.ts`](packages/shared/neon.ts) sends that host's queries to the proxy on port 4444. Offline, add `127.0.0.1 db.localtest.me` to `/etc/hosts`.
- `/keys` signs in with the Clerk development instance, and `astro dev` forwards its `/keys/api/*` calls to the local files Worker. That Worker accepts session tokens from `http://localhost:4321` only with a `pk_test_` key, so keep the site on that port.
- The homepage explorer calls the local API Worker. Previews and signed manifest URLs still point at `docxcorp.us/documents`.

## Docker

The image idles so you can `docker exec` into it for long runs. Its `DATABASE_URL` must be one the container can reach (`localhost` is the container itself). Without R2 credentials, `extract` uses `/app/corpus`, so mount a volume there. To run it against production, start it through secretspec and pass the keys by name, which `docker run` reads from its own environment and prefers over `.env`:

```bash
docker build -t docx-corpus .
docker run -d --name docx-corpus --env-file .env -v "$PWD/corpus:/app/corpus" docx-corpus   # Local
secretspec run --profile production -- docker run -d --name docx-corpus --env-file .env \
  -e DATABASE_URL -e CLOUDFLARE_ACCOUNT_ID -e R2_ACCESS_KEY_ID -e R2_SECRET_ACCESS_KEY docx-corpus   # Production
docker exec -it docx-corpus bun run corpus scrape --crawl 3
```

## Takedown requests

If you own a document and want it removed, email [help@docxcorp.us](mailto:help@docxcorp.us) with its hash or URL and proof of ownership. Requests are processed within 7 days.

## License

- Pipeline source code: [MIT](LICENSE).
- Dataset metadata: [ODC-BY 1.0](https://opendatacommons.org/licenses/by/1-0/). Credit it as "docx-corpus by SuperDoc (https://docxcorp.us)".
- Individual documents: copyright stays with their original authors.
