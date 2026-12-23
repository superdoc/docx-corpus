# Contributing

Requires Bun, Node `^22.22.1 || >=24.11.0`, Git 2.32 or later, and uv. [RUNNING.md](RUNNING.md) says how to run the pipeline.

## Verify

`bun run verify` runs the checks CI runs. It needs Docker, psql and zip, and runs the database tests against a throwaway database in the docker compose Postgres. To use your own database instead, set `TEST_DATABASE_URL` to a separate one loaded from `db/schema.sql`. The tests delete its rows.
