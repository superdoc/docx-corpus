# Run the pipeline yourself

The same code builds docxcorp.us. If you only need the files, [download them](README.md#get-the-data) instead: it is much faster than collecting them again.

## Try it on your machine

This collects Word files from the Internet Archive into a local folder and extracts their text. It needs [Bun](https://bun.sh), [uv](https://docs.astral.sh/uv/) and Docker, and no cloud account.

```bash
bun install
cp .env.example .env                       # Local database and folder
docker compose up -d --wait                # Postgres, with the schema loaded
bun run setup:extractor                    # Python packages for text extraction

bun run corpus run archive-org --local     # Press Ctrl-C once you have enough files
bun run corpus extract -b 10
bun run corpus status
```

Files you may publish are saved in `corpus/documents/`, with their text in `corpus/extracted/`. Every file, including those whose license doesn't allow it, is under `corpus/private/`. Run the same commands again to continue where you stopped. `bun run corpus --help` lists every command, and each one has its own `--help`.

## Other sources

`bun run corpus sources` lists them. Add `--local` to store files in a folder, or set the R2 variables below to use a bucket. Don't mix the two in one database: `--local` refuses to run while the R2 variables are set.

| Source | What it needs |
| --- | --- |
| `archive-org` | Nothing else |
| `cellar` | Time: the first listing can take minutes to load |
| `dataverse` | A network that Harvard Dataverse accepts. It answers some with HTTP 403 |
| `pmc` | `PMC_INDEX_DIR`, a folder for its index |
| `zenodo` | `ZENODO_INDEX_DIR`, a folder for its index |
| `eot` | An index: `uv run --script packages/scraper/src/sources/eot/prepare.py EOT-2024`, then `EOT_INDEX_DIR=$HOME/.cache/docx-corpus/eot` |

## Common Crawl

Most of the corpus comes from Common Crawl. Its public website limits requests, so two AWS Lambdas read its S3 bucket from the same region and write to a Cloudflare R2 bucket. You pay for both.

1. Create an R2 bucket and an API token that can read and write it. Set `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_BUCKET_NAME` in `.env`.
2. Create an IAM role for the Lambdas that can read `arn:aws:s3:::commoncrawl` and its objects (`s3:ListBucket`, `s3:GetObject`) and write CloudWatch logs.
3. Create both functions in `us-east-1`. This creates `cdx-filter`:

   ```bash
   bun run --cwd apps/cdx-filter build
   aws lambda create-function --region us-east-1 --function-name cdx-filter \
     --runtime nodejs22.x --architectures arm64 --handler index.handler \
     --memory-size 2048 --timeout 900 --role <role ARN> \
     --zip-file fileb://apps/cdx-filter/function.zip \
     --environment "Variables={R2_ACCOUNT_ID=...,R2_ACCESS_KEY_ID=...,R2_SECRET_ACCESS_KEY=...,R2_BUCKET_NAME=...}"
   ```

   For `cc-fetch`, change the name in all three places and use `--memory-size 1024 --timeout 300`.
4. Filter one crawl, then download its files:

   ```bash
   bun run corpus cdx-filter --latest 1
   bun run corpus scrape --crawl 1 --fetch lambda
   ```

## Before you run it at scale

- Requests identify themselves as `docx-corpus`. Put your own name and contact in `USER_AGENT` in `packages/scraper/src/sources/types.ts` and `packages/scraper/src/warc/range.ts`, so site owners reach you.
- `manifest.txt` and `corpus takedown` print docxcorp.us addresses. Put your own in `PUBLIC_ORIGIN` in `packages/shared/src/storage/keys.ts`.
- Files are untrusted and can contain personal data. If you publish them, handle removal requests: `bun run corpus takedown --help`.
- Categories are not part of this code. [METHODOLOGY.md](METHODOLOGY.md#labels) says how ours are made.
