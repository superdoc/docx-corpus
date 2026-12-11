# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "boto3>=1.35.0",
#     "psycopg2-binary>=2.9.0",
#     "python-dotenv>=1.0.0",
# ]
# ///
"""
Serve corrected bytes in place for documents affected by the pre-477d1b9 WARC
trailing-bytes bug (issue #8).

Background:
  republish_corrected_objects.py (migration 006) wrote clean bytes to a new key
  documents/{corrected_id}.docx but deliberately left the original
  documents/{raw_id}.docx untouched. Every consumer surface - the website, the
  /v1 API, manifest.txt, and the HuggingFace export - addresses files by raw_id,
  so downloads still serve the broken bytes.

  This script closes that gap the cheap way: for each status='corrected' row it
  does a server-side copy of documents/{corrected_id}.docx OVER
  documents/{raw_id}.docx. The URL, the documents-table id, the extracted text
  (extracted/{raw_id}.txt), the embedding, and the classification are all keyed
  by raw_id and stay valid - only the stored bytes change. The trimmed 4 bytes
  sat after the ZIP end-of-central-directory, so no ZIP reader ever saw them and
  the extracted text is byte-for-byte identical; nothing downstream is recomputed.

  The additive documents/{corrected_id}.docx objects are left in place as
  provenance and as the verified source for the copy.

State / resumability:
  served_at in document_corrections (migration 008) is the checkpoint.
    NULL  -> raw key still holds the original (buggy) bytes
    NOW() -> raw key overwritten with corrected bytes
  Re-runs select only status='corrected' AND served_at IS NULL, so an interrupted
  sweep resumes where it stopped. The server-side copy is idempotent, so a row
  copied but not yet marked (crash between PUT and COMMIT) is simply copied again.

Caching note:
  docxcorp.us is fronted by a CDN. Files never requested before serve the fresh
  corrected bytes on first fetch, but any URL already cached at the edge keeps
  serving the stale (buggy) copy until its TTL expires or the cache is purged.
  Purge the CDN (or at least the known-hot URLs) after the sweep, then re-verify
  issue #8's example file.

Usage:
  uv run scripts/serve_corrected_inplace.py                       # dry-run preflight, all
  uv run scripts/serve_corrected_inplace.py --limit 100           # dry-run, first 100
  uv run scripts/serve_corrected_inplace.py --commit --limit 100  # overwrite first 100
  uv run scripts/serve_corrected_inplace.py --commit              # full sweep
  # shard across processes by raw_id range (lower bound exclusive, upper exclusive):
  uv run scripts/serve_corrected_inplace.py --commit --id-start 0 --id-end 4 &
  uv run scripts/serve_corrected_inplace.py --commit --id-start 4 --id-end 8 &
  uv run scripts/serve_corrected_inplace.py --commit --id-start 8 --id-end c &
  uv run scripts/serve_corrected_inplace.py --commit --id-start c --id-end g &

Dry-run is a read-only preflight: it HEADs each source documents/{corrected_id}.docx
and confirms it exists and its size matches corrected_file_size_bytes, so a clean
dry-run is strong evidence the --commit sweep will succeed.

Exit codes:
  0 when the sweep finishes, even if rows failed. Failed rows stay served_at NULL
    and are reported for retry. R2 errors, including an unreachable endpoint, are
    per-row failures, so check the failed count.
  1 on fatal errors (missing env, DB unreachable)
"""

from __future__ import annotations

import argparse
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import boto3
import psycopg2
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError
from dotenv import load_dotenv

DOCX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


@dataclass
class Row:
    raw_id: str
    corrected_id: str
    corrected_size: int | None


@dataclass
class Result:
    raw_id: str
    ok: bool
    error: str | None = None


def open_db(database_url: str):
    return psycopg2.connect(database_url)


def open_r2(max_pool: int):
    """S3-compatible client for Cloudflare R2. The connection pool must cover the
    worker count or boto3 serializes concurrent calls onto too few sockets."""
    account_id = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    cfg = BotoConfig(
        max_pool_connections=max_pool,
        retries={"max_attempts": 5, "mode": "standard"},
    )
    return boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
        region_name="auto",
        config=cfg,
    )


def select_batch(conn, batch_size: int, cursor_id: str, id_end: str | None) -> list[Row]:
    """Next batch of corrected-but-unserved rows with raw_id > cursor_id, ordered
    by raw_id. Keyset pagination (not OFFSET) so the partial index does an index
    range scan and so dry-run - which never marks served_at - still terminates."""
    where = ["status = 'corrected'", "served_at IS NULL", "raw_id > %s"]
    params: list = [cursor_id]
    if id_end is not None:
        where.append("raw_id < %s")
        params.append(id_end)
    sql = f"""
        SELECT raw_id, corrected_id, corrected_file_size_bytes
        FROM document_corrections
        WHERE {" AND ".join(where)}
        ORDER BY raw_id
        LIMIT %s
    """
    params.append(batch_size)
    with conn.cursor() as cur:
        cur.execute(sql, tuple(params))
        return [Row(r[0], r[1], r[2]) for r in cur.fetchall()]


def process_one(s3, bucket: str, row: Row, commit: bool, verify: bool) -> Result:
    """Dry-run: HEAD the source and confirm it exists + size matches the DB.
    Commit: server-side copy source OVER the raw key, then (optionally) HEAD the
    raw key to confirm the corrected-sized object landed.

    Catches everything so one malformed object can't kill a long sweep; failures
    leave served_at NULL for retry on a later run."""
    src = f"documents/{row.corrected_id}.docx"
    dst = f"documents/{row.raw_id}.docx"
    try:
        if not commit:
            head = s3.head_object(Bucket=bucket, Key=src)
            if row.corrected_size is not None and head["ContentLength"] != row.corrected_size:
                return Result(
                    row.raw_id,
                    False,
                    f"source size {head['ContentLength']} != recorded {row.corrected_size}",
                )
            return Result(row.raw_id, True)

        # REPLACE (not COPY) so the served object always carries the docx content
        # type, independent of whatever metadata the source object happens to hold.
        s3.copy_object(
            Bucket=bucket,
            Key=dst,
            CopySource={"Bucket": bucket, "Key": src},
            MetadataDirective="REPLACE",
            ContentType=DOCX_CONTENT_TYPE,
        )
        if verify:
            head = s3.head_object(Bucket=bucket, Key=dst)
            if row.corrected_size is not None and head["ContentLength"] != row.corrected_size:
                return Result(
                    row.raw_id,
                    False,
                    f"dest size {head['ContentLength']} != expected {row.corrected_size}",
                )
        return Result(row.raw_id, True)
    except ClientError as e:
        return Result(row.raw_id, False, e.response["Error"].get("Code", "unknown"))
    except Exception as e:  # noqa: BLE001 - one bad object must not kill the sweep
        return Result(row.raw_id, False, f"{type(e).__name__}: {e}")


def mark_served(conn, raw_ids: list[str]) -> None:
    if not raw_ids:
        return
    with conn.cursor() as cur:
        cur.execute(
            "UPDATE document_corrections SET served_at = NOW() "
            "WHERE raw_id = ANY(%s) AND status = 'corrected'",
            (raw_ids,),
        )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    ap.add_argument(
        "--commit",
        action="store_true",
        help="Overwrite raw R2 objects in place. Without this flag, runs a read-only preflight.",
    )
    ap.add_argument("--batch", type=int, default=1000, help="DB select batch size (default 1000).")
    ap.add_argument(
        "--workers", type=int, default=32, help="Concurrent R2 operations (default 32)."
    )
    ap.add_argument("--limit", type=int, default=None, help="Cap objects processed this run.")
    ap.add_argument(
        "--no-verify",
        action="store_true",
        help="Skip the post-copy HEAD size check (faster, less safe).",
    )
    ap.add_argument(
        "--id-start",
        default="",
        help="Lower bound (exclusive) on raw_id for sharding. Hex string; default '' (all).",
    )
    ap.add_argument(
        "--id-end",
        default=None,
        help=(
            "Upper bound (exclusive) on raw_id. Use 'g' as the topmost bound to include"
            " all 'f...' ids."
        ),
    )
    ap.add_argument("--verbose", action="store_true", help="Print each failure to stderr.")
    args = ap.parse_args(argv)

    load_dotenv()
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        print("error: DATABASE_URL not set", file=sys.stderr)
        return 1
    bucket = os.environ.get("R2_BUCKET_NAME", "docx-corpus")
    for var in ("CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
        if not os.environ.get(var):
            print(f"error: {var} not set", file=sys.stderr)
            return 1

    verify = not args.no_verify
    conn = open_db(database_url)
    conn.autocommit = False
    s3 = open_r2(max_pool=max(args.workers + 4, 8))

    counts = {"ok": 0, "failed": 0}
    total = 0
    cursor_id = args.id_start
    last_progress = time.monotonic()
    start = time.monotonic()

    def emit(force: bool = False) -> None:
        nonlocal last_progress
        now = time.monotonic()
        if not force and now - last_progress < 10:
            return
        last_progress = now
        rate = total / max(now - start, 1e-6)
        head = cursor_id[:12] if cursor_id else "(start)"
        print(
            f"[{total} processed] ok={counts['ok']} failed={counts['failed']} "
            f"({rate:.0f}/s) cursor>{head}",
            file=sys.stderr,
        )

    try:
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            while args.limit is None or total < args.limit:
                remaining = None if args.limit is None else args.limit - total
                batch_size = min(args.batch, remaining) if remaining is not None else args.batch
                rows = select_batch(conn, batch_size, cursor_id, args.id_end)
                if not rows:
                    break

                results = list(
                    ex.map(lambda r: process_one(s3, bucket, r, args.commit, verify), rows)
                )

                served_ok: list[str] = []
                for res in results:
                    if res.ok:
                        counts["ok"] += 1
                        served_ok.append(res.raw_id)
                    else:
                        counts["failed"] += 1
                        if args.verbose:
                            print(f"FAIL {res.raw_id}: {res.error}", file=sys.stderr)

                total += len(rows)
                cursor_id = rows[-1].raw_id  # keyset advance

                if args.commit and served_ok:
                    mark_served(conn, served_ok)
                    conn.commit()

                emit()
        emit(force=True)
    finally:
        conn.close()

    elapsed = time.monotonic() - start
    mode = "committed" if args.commit else "preflight (dry-run)"
    print(
        f"\n{mode}: {counts['ok']} ok, {counts['failed']} failed, "
        f"{total} processed in {elapsed:.0f}s",
        file=sys.stderr,
    )
    if counts["failed"]:
        print(
            "failed rows kept served_at NULL; re-run to retry (use --verbose to list them).",
            file=sys.stderr,
        )
    if not args.commit:
        print(
            "(dry-run preflight; pass --commit to overwrite raw objects in place)", file=sys.stderr
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
