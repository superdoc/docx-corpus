# Contributing

Requires Bun, Node `^22.22.1 || >=24.11.0`, Git 2.32 or later, and uv for `bun run check:python`. [PRODUCT.md](PRODUCT.md) says what belongs in this project.

## Database tests

They run only when `TEST_DATABASE_URL` is set. Point it at a separate database:

```bash
docker compose up -d
docker exec docx-corpus-postgres-1 createdb -U postgres docx_corpus_test 2>/dev/null || true
docker exec -i docx-corpus-postgres-1 psql -U postgres -d docx_corpus_test < db/schema.sql
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun test
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/docx_corpus_test bun run check:python
```

## Logging

The files Worker never logs download keys, URL signatures, raw IPs or Clerk tokens.
