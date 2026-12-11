# cdx-filter

AWS Lambda that filters one Common Crawl CDX index file for `.docx` URLs and writes them to R2 at `cdx-filtered/{crawl-id}/*.jsonl`. It runs in `us-east-1`, next to Common Crawl's S3 bucket, which avoids the rate limits on Common Crawl's HTTPS API. From the repo root, `bun run corpus cdx-filter` shows which crawls still need filtering, and `--latest 1` or `--crawl <id>` invokes the Lambda.

## Setup

### 1. Create IAM role

```bash
# Create role
aws iam create-role --role-name lambda-cdx-filter \
  --assume-role-policy-document '{
    "Version": "2012-10-17",
    "Statement": [{
      "Effect": "Allow",
      "Principal": {"Service": "lambda.amazonaws.com"},
      "Action": "sts:AssumeRole"
    }]
  }'

# Attach policies
aws iam attach-role-policy --role-name lambda-cdx-filter \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole

aws iam create-policy --policy-name commoncrawl-read \
  --policy-document '{
    "Version": "2012-10-17",
    "Statement": [{
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:ListBucket"],
      "Resource": ["arn:aws:s3:::commoncrawl", "arn:aws:s3:::commoncrawl/*"]
    }]
  }'

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
aws iam attach-role-policy --role-name lambda-cdx-filter \
  --policy-arn arn:aws:iam::${ACCOUNT_ID}:policy/commoncrawl-read
```

### 2. Deploy

Run from `apps/cdx-filter`. The Lambda gets the R2 keys from the `production` profile in [`secretspec.toml`](../../secretspec.toml). The subshell exports the root `.env` (including `R2_BUCKET_NAME`, and `AWS_PROFILE` if you set it there) without leaving it in your shell, and the AWS CLI prints only the function's state, not its environment:

```bash
bun install
bun run build

(set -a && . ../../.env && set +a && secretspec run --profile production -- sh -c '
  ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
  aws lambda create-function \
    --function-name cdx-filter \
    --runtime nodejs20.x \
    --handler index.handler \
    --zip-file fileb://function.zip \
    --role arn:aws:iam::${ACCOUNT_ID}:role/lambda-cdx-filter \
    --memory-size 2048 \
    --timeout 900 \
    --architectures arm64 \
    --region us-east-1 \
    --environment "Variables={R2_ACCOUNT_ID=${CLOUDFLARE_ACCOUNT_ID},R2_ACCESS_KEY_ID=${R2_ACCESS_KEY_ID},R2_SECRET_ACCESS_KEY=${R2_SECRET_ACCESS_KEY},R2_BUCKET_NAME=${R2_BUCKET_NAME:-docx-corpus}}" \
    --query State --output text
')
```

### 3. Update (after code changes)

Run from `apps/cdx-filter`. This rebuilds `function.zip` and uploads it to the existing function in `us-east-1`:

```bash
bun run deploy
```

### Rotate the R2 keys

The Lambda keeps its own copy of the R2 key pair. After saving a new pair with `secretspec set`, give it to the Lambda and wait for the update to finish. Lambda keeps the old pair until then. After this prints `Successful`, wait 15 minutes (the function's timeout) so invocations that started with the old pair can finish, then revoke it. If the update or the wait fails, keep the old pair active:

```bash
(set -a && . ../../.env && set +a && secretspec run --profile production -- sh -c '
  aws lambda update-function-configuration \
    --function-name cdx-filter \
    --region us-east-1 \
    --environment "Variables={R2_ACCOUNT_ID=${CLOUDFLARE_ACCOUNT_ID},R2_ACCESS_KEY_ID=${R2_ACCESS_KEY_ID},R2_SECRET_ACCESS_KEY=${R2_SECRET_ACCESS_KEY},R2_BUCKET_NAME=${R2_BUCKET_NAME:-docx-corpus}}" \
    --query LastUpdateStatus --output text &&
  aws lambda wait function-updated --function-name cdx-filter --region us-east-1 &&
  aws lambda get-function-configuration --function-name cdx-filter --region us-east-1 \
    --query LastUpdateStatus --output text
')
```

## Monitor

```bash
aws logs tail /aws/lambda/cdx-filter --follow --region us-east-1
```
