#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
unset PGDATABASE

fail() {
  echo "verify: $1" >&2
  exit 1
}

command -v psql > /dev/null || fail "needs psql, the PostgreSQL client, on the PATH."

if [ -z "${TEST_DATABASE_URL:-}" ]; then
  command -v docker > /dev/null || fail "needs Docker for its test database, or TEST_DATABASE_URL set to a database loaded from db/schema.sql."
  docker compose -p docx-corpus up -d --wait --no-recreate postgres ||
    fail "could not start the docker compose Postgres. If its container came from a deleted worktree, run 'docker compose -p docx-corpus rm -sf postgres' and retry."
  admin=postgres://postgres:postgres@localhost:5432/postgres
  name="docx_corpus_test_$(date +%s)_$$"
  trap 'psql -X -q "$admin" -c "DROP DATABASE IF EXISTS $name WITH (FORCE)"' EXIT
  trap 'exit 1' HUP INT TERM
  psql -X -q -v ON_ERROR_STOP=1 "$admin" -c "CREATE DATABASE $name"
  # Stale fixture statistics can trigger expensive JIT compilation on tiny test tables.
  psql -X -q -v ON_ERROR_STOP=1 "$admin" -c "ALTER DATABASE $name SET jit = off"
  TEST_DATABASE_URL="postgres://postgres:postgres@localhost:5432/$name"
  psql -X -q -v ON_ERROR_STOP=1 "$TEST_DATABASE_URL" -f db/schema.sql > /dev/null
  export TEST_DATABASE_URL
  echo "verify: using the throwaway database $name"
fi
psql -X -q -v ON_ERROR_STOP=1 "$TEST_DATABASE_URL" -c "SELECT FROM documents LIMIT 1" > /dev/null ||
  fail "cannot query the documents table at TEST_DATABASE_URL. Check that it is reachable and loaded from db/schema.sql."

bun run lint
bun run typecheck
bun test --no-env-file --coverage --coverage-reporter=lcov
bun run check:python
bun run --cwd apps/cc-fetch build
bun run --cwd apps/cdx-filter build
cd apps/files && bunx wrangler deploy --dry-run
