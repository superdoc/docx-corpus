# cc-fetch

AWS Lambda that downloads `.docx` files from Common Crawl for `corpus scrape --fetch lambda`. It runs in `us-east-1`, next to Common Crawl's S3 bucket, so it avoids the throttling on `data.commoncrawl.org`.

Each invocation takes up to 50 records, `{ crawlId, records: [{ url, warcFilename, offset, length }] }`. For each record it reads the record's byte range from `s3://commoncrawl/<warcFilename>`, retrying `SlowDown` and 5xx with backoff until less than 30 seconds of the timeout would be left, parses the WARC record, and checks the body is a docx. If R2 has no `documents/{sha256}.docx` yet, it uploads the docx to a staging key of its own, `incoming/{sha256}/{uuid}.docx`. It returns one result per record, in order: `{ url, status, sha256?, sizeBytes?, stagingKey?, contentDisposition?, error? }`, where `status` is `staged`, `exists`, `invalid`, `fetch_failed` or `storage_failed`. The CLI records both failures for retry. A storage failure also stops the scrape and leaves the manifest unchanged. Rerunning the command retries interrupted uploads and Lambda requests automatically. The Lambda never touches Postgres or writes to `documents/`. The CLI checks takedowns and duplicates, writes the rows, and then either copies an accepted staged file to `documents/` (unless `documents/` already has it) and deletes the staged copy, or deletes only the staged copy. Nothing in the scrape path deletes from `documents/`.

A scrape interrupted mid-batch can leave files under `incoming/`. They are harmless and never public: the bucket's custom domain bypasses the site Worker only for `documents/*`, `extracted/*`, `manifest.txt*` and `data/*`, so docxcorp.us cannot serve `incoming/*`. To clean them up, delete `incoming/` while no scrape is running, or add an R2 lifecycle rule that deletes objects under `incoming/` after one day.

The WARC parsing and docx checks are the scraper's own, from `@docx-corpus/scraper/core`, bundled into one file.

## Setup

### 1. Create the IAM role

The role can read Common Crawl's objects and write the function's logs, nothing else. The R2 keys come from the function's environment. Without `s3:ListBucket`, a missing WARC file fails with `AccessDenied` instead of `NoSuchKey`.

```bash
aws iam create-role --role-name lambda-cc-fetch \
  --assume-role-policy-document '{
    "Version": "2012-10-17",
    "Statement": [{
      "Effect": "Allow",
      "Principal": {"Service": "lambda.amazonaws.com"},
      "Action": "sts:AssumeRole"
    }]
  }'

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
aws iam put-role-policy --role-name lambda-cc-fetch --policy-name cc-fetch \
  --policy-document '{
    "Version": "2012-10-17",
    "Statement": [
      {
        "Effect": "Allow",
        "Action": "s3:GetObject",
        "Resource": "arn:aws:s3:::commoncrawl/*"
      },
      {
        "Effect": "Allow",
        "Action": "logs:CreateLogGroup",
        "Resource": "arn:aws:logs:us-east-1:'"${ACCOUNT_ID}"':*"
      },
      {
        "Effect": "Allow",
        "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
        "Resource": "arn:aws:logs:us-east-1:'"${ACCOUNT_ID}"':log-group:/aws/lambda/cc-fetch:*"
      }
    ]
  }'
```

### 2. Deploy

Run from `apps/cc-fetch`. The Lambda gets the R2 keys from the `production` profile in [`secretspec.toml`](../../secretspec.toml). The subshell exports the root `.env` (including `R2_BUCKET_NAME`, and `AWS_PROFILE` if you set it there) without leaving it in your shell, and the AWS CLI prints only the function's state, not its environment:

```bash
bun install
bun run build

(set -a && . ../../.env && set +a && secretspec run --profile production -- sh -c '
  ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
  aws lambda create-function \
    --function-name cc-fetch \
    --runtime nodejs22.x \
    --handler index.handler \
    --zip-file fileb://function.zip \
    --role arn:aws:iam::${ACCOUNT_ID}:role/lambda-cc-fetch \
    --memory-size 1024 \
    --timeout 300 \
    --architectures arm64 \
    --region us-east-1 \
    --environment "Variables={R2_ACCOUNT_ID=${CLOUDFLARE_ACCOUNT_ID},R2_ACCESS_KEY_ID=${R2_ACCESS_KEY_ID},R2_SECRET_ACCESS_KEY=${R2_SECRET_ACCESS_KEY},R2_BUCKET_NAME=${R2_BUCKET_NAME:-docx-corpus}}" \
    --query State --output text
')
```

### 3. Update (after code changes)

Run from `apps/cc-fetch`. This rebuilds `function.zip`, uploads it to the existing function in `us-east-1`, and prints the update status:

```bash
bun run deploy
```

### Rotate the R2 keys

The Lambda keeps its own copy of the R2 key pair. After saving a new pair with `secretspec set`, give it to the Lambda and wait for the update to finish. Lambda keeps the old pair until then. After this prints `Successful`, wait 5 minutes (the function's timeout) so invocations that started with the old pair can finish, then revoke it. If the update or the wait fails, keep the old pair active:

```bash
(set -a && . ../../.env && set +a && secretspec run --profile production -- sh -c '
  aws lambda update-function-configuration \
    --function-name cc-fetch \
    --region us-east-1 \
    --environment "Variables={R2_ACCOUNT_ID=${CLOUDFLARE_ACCOUNT_ID},R2_ACCESS_KEY_ID=${R2_ACCESS_KEY_ID},R2_SECRET_ACCESS_KEY=${R2_SECRET_ACCESS_KEY},R2_BUCKET_NAME=${R2_BUCKET_NAME:-docx-corpus}}" \
    --query LastUpdateStatus --output text &&
  aws lambda wait function-updated --function-name cc-fetch --region us-east-1 &&
  aws lambda get-function-configuration --function-name cc-fetch --region us-east-1 \
    --query LastUpdateStatus --output text
')
```

## Monitor

Each invocation logs one line with its crawl and a count per status.

```bash
aws logs tail /aws/lambda/cc-fetch --follow --region us-east-1
```
