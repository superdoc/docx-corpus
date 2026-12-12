# Contributing

## Checks

The checks and the pre-commit hook need Bun, Node `^22.22.1 || >=24.11.0`, and Git 2.32 or later.

```bash
bun run lint           # format, lint and type checks; `bun run lint --fix` fixes what it can
bun run typecheck
bun test
bun run check:python   # ruff, pyright and the Python tests; needs uv
```

The database tests in `bun test` and `bun run check:python` run only when `TEST_DATABASE_URL` is set. The TypeScript ones delete every row in `documents` and `document_corrections`, so they refuse a URL that is not on localhost and has no "test" in its database name. Point it at a separate database:

```bash
docker exec docx-corpus-postgres-1 createdb -U postgres docx_corpus_test 2>/dev/null || true
docker exec -i docx-corpus-postgres-1 psql -U postgres -d docx_corpus_test < db/schema.sql
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun test
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun run check:python
```

## Migrations

`db/schema.sql` is the production schema, and a new database needs only that file. To change the schema, add the next numbered file to `db/migrations/` and make the same change in `db/schema.sql`. `bun run corpus db migrate` lists the migrations a database hasn't run, and `--apply` runs them in order with `psql -v ON_ERROR_STOP=1`, stopping at the first failure. It records each one in `schema_migrations` with its SHA-256 and refuses to run if a recorded file has changed. A database created from `schema.sql` runs `--apply` once to record every migration, which changes nothing there; one migrated by hand records them without running them with `--baseline <last file it ran>`. `db/schema.test.ts` fails if a migration changes anything `schema.sql` doesn't already have. After migration 016, run [`db/worker-roles.sql`](db/worker-roles.sql) as the database owner (see [Database roles](docs/operations.md#database-roles)). The migrations upgrade production only. A local database created from a `schema.sql` written before it matched production has different column types, nullability, index names, and column order that no migration changes, so recreate it from the current `schema.sql`.

Migration 015 replaces the manual reruns of migration 010. It marks existing eligible copies as duplicates and installs Postgres triggers that check copies when a correction starts being served, a document is uploaded, or a classification changes. The original download URL stays in the catalog. If only the clean copy has a classification, it stays listed until the original gets one too. As in migration 010, retirement is one-way. Editing a correction record alone cannot verify the bytes in storage or republish a retired copy.

## Run the site and Workers locally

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

## Layout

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

Production secrets, database roles and the Lambda scrape are in [docs/operations.md](docs/operations.md).
