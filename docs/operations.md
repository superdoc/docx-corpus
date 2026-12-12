# Operations

Running the pipeline against production and managing its keys. For local development, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Secrets

Plain settings go in `.env` (see [`.env.example`](../.env.example)). Secrets are declared in [`secretspec.toml`](../secretspec.toml) and kept in the `docx-corpus` 1Password vault, never in `.env`. If that vault isn't in your default 1Password account, set `OP_ACCOUNT` to the account's sign-in address so secretspec and keypin look there. `corpus` needs no secrets locally: `.env` points `DATABASE_URL` at the docker compose Postgres. Each profile is a separate set of keys:

| Profile | Used by | Keys |
|---|---|---|
| `production` | Running `corpus` against production from your machine | `DATABASE_URL` (read-write), `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |
| `deploy` | GitHub Actions, including the site build, and the `docx-corpus-api` and `docx-corpus-files` Workers | `DATABASE_URL` (a [`docx_corpus_api` member](#database-roles)), `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `METER_SECRET`, `USAGE_TOKEN`, `FILES_DATABASE_URL` (a `docx_corpus_files` member), `URL_SIGNING_SECRET`, `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` |
| `development` | [Running the site and the Workers on your machine](../CONTRIBUTING.md#run-the-site-and-workers-locally) | `CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` of the Clerk development instance, `METER_SECRET`, `USAGE_TOKEN`, `URL_SIGNING_SECRET`; `DATABASE_URL` and `FILES_DATABASE_URL` default to the docker compose Postgres |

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

Until `docx-corpus-files` exists, its Worker destination fails: once [`deploy-files.yml`](../.github/workflows/deploy-files.yml) has deployed it with the GitHub secrets, run `keypin rotate <KEY> --profile deploy` again to finish. A new `METER_SECRET` starts the day's download counts over, and a new `URL_SIGNING_SECRET` ends every signed manifest URL.

`DATABASE_URL` and `FILES_DATABASE_URL` have a Neon issuer that moves each to the other [login member](#database-roles) of its group and resets that member's password. A reset drops every open connection to the compute, including `corpus` commands running against production.

`CLERK_SECRET_KEY` has no issuer: make a new secret key for the production instance in the Clerk dashboard, save it with `secretspec set CLERK_SECRET_KEY --profile deploy`, run `keypin publish CLERK_SECRET_KEY --profile deploy`, and delete the old key in Clerk.

The R2 keys have no issuer or destination yet: make a new pair in Cloudflare, save both with `secretspec set <NAME> --profile production` and set each item's `rotated` date to today, give the pair to the [cdx-filter](../apps/cdx-filter/README.md#rotate-the-r2-keys) and [cc-fetch](../apps/cc-fetch/README.md#rotate-the-r2-keys) Lambdas, and revoke the old pair 15 minutes after both updates report `Successful`.

## Database roles

The site build and the two Workers connect to production as login members of two group roles that [`db/worker-roles.sql`](../db/worker-roles.sql) creates and grants. `docx_corpus_api` reads documents, the served columns of `document_corrections` and download keys' hashes. `docx_corpus_files` records download accounts, keys and counts. Neither group can log in. Each has two members, `_a` and `_b`, so keypin can reset one's password while the Workers use the other. Set them up once as the database owner, with the `production` profile's read-write `DATABASE_URL`:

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

## Scrape through the Lambda

`data.commoncrawl.org` throttles scrapes with 503s and 403 blocks. With `--fetch lambda`, the CLI sends records in batches of 50 to the [cc-fetch Lambda](../apps/cc-fetch/README.md), which reads them from Common Crawl's S3 bucket in `us-east-1`, validates them, and stages new documents in R2 under `incoming/`. The CLI still picks the URLs, deduplicates, and writes every row, then moves each accepted document into `documents/`. A scrape that stops midway can leave files in `incoming/`; they are never served, and the [cc-fetch README](../apps/cc-fetch/README.md) says how to clean them up. `--retry-failed` works the same way:

```bash
secretspec run --profile production -- bun run corpus scrape --crawl CC-MAIN-2026-12 --fetch lambda
secretspec run --profile production -- bun run corpus scrape --crawl CC-MAIN-2026-12 --fetch lambda --retry-failed
```

Your AWS credentials need `lambda:InvokeFunction` on `arn:aws:lambda:us-east-1:<account>:function:cc-fetch`. `--lambda-concurrency` (default 10) sets how many batches run at once.

Reading from S3 inside `us-east-1` is free, but each document uploaded to R2 leaves AWS at about $0.09/GB. At about 0.5 MB per docx, 100,000 new documents are about 50 GB, or $4.50, plus a little Lambda time. Documents already in R2 are not uploaded again.

## Docker

The image idles so you can `docker exec` into it for long runs. Its `DATABASE_URL` must be one the container can reach (`localhost` is the container itself). Without R2 credentials, `extract` uses `/app/corpus`, so mount a volume there. To run it against production, start it through secretspec and pass the keys by name, which `docker run` reads from its own environment and prefers over `.env`:

```bash
docker build -t docx-corpus .
docker run -d --name docx-corpus --env-file .env -v "$PWD/corpus:/app/corpus" docx-corpus   # Local
secretspec run --profile production -- docker run -d --name docx-corpus --env-file .env \
  -e DATABASE_URL -e CLOUDFLARE_ACCOUNT_ID -e R2_ACCESS_KEY_ID -e R2_SECRET_ACCESS_KEY docx-corpus   # Production
docker exec -it docx-corpus bun run corpus scrape --crawl 3
```
