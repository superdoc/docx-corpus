# Contributing

Requires Bun, Node `^22.22.1 || >=24.11.0`, Git 2.32 or later, and uv for `bun run check:python`. [PRODUCT.md](PRODUCT.md) says what belongs in this project.

## Database tests

They run only when `TEST_DATABASE_URL` is set. Point it at a separate database:

```bash
docker exec docx-corpus-postgres-1 createdb -U postgres docx_corpus_test 2>/dev/null || true
docker exec -i docx-corpus-postgres-1 psql -U postgres -d docx_corpus_test < db/schema.sql
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun test
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun run check:python
```

## Run the site and Workers locally

`bun run dev:site`, `dev:api` and `dev:files` read their keys from secretspec's `development` profile. Create them once:

```bash
for key in METER_SECRET USAGE_TOKEN URL_SIGNING_SECRET; do
  openssl rand -base64 32 | tr -d '\n' | secretspec set "$key" --from-file - --profile development
done
secretspec set CLERK_PUBLISHABLE_KEY --profile development   # pk_test_... of a Clerk development instance
secretspec set CLERK_SECRET_KEY --profile development        # sk_test_...
secretspec check --profile development
```

- Don't create a `.dev.vars` file: while one exists, `wrangler dev` ignores the keys passed in from the environment.
- Offline, add `127.0.0.1 db.localtest.me` to `/etc/hosts`.
- Put a document in the local bucket from `apps/files` with `bunx wrangler r2 object put docx-corpus/documents/<id>.docx --file <path> --local`.

## Logging

The files Worker never logs download keys, URL signatures, raw IPs or Clerk tokens.
