# /// script
# requires-python = ">=3.11"
# dependencies = ["pyarrow>=17", "duckdb>=1.1", "boto3>=1.34"]
# ///
"""
Turn one End of Term crawl's Parquet index into the JSONL shards the eot source enumerates.

The index (s3://eotarchive/eot-index/table/eot-main/crawl=EOT-YYYY/*.parquet) has Common Crawl's
columnar schema, 60 row groups per file and no page index. Each row group is read in two passes:
first the status and MIME columns, then the location columns only when the row group holds a
candidate. Candidates follow Common Crawl's rule (HTTP 200 and a docx MIME type, declared or
detected). Every capture becomes one Common Crawl CDX JSON line. Captures with the same content
digest share a shard, earliest first, so the adapter can fetch one and keep the rest as fallbacks.

Usage:
  uv run --script packages/scraper/src/sources/eot/prepare.py EOT-2016
  uv run --script packages/scraper/src/sources/eot/prepare.py EOT-2016 --upload
  uv run --script packages/scraper/src/sources/eot/prepare.py EOT-2012 --files 1 --row-groups 2

The index is read anonymously and nothing else leaves the machine unless --upload is given.
Output goes to --out (default ~/.cache/docx-corpus/eot/<crawl>): staging/ holds one Parquet file
per index file, so an interrupted run resumes, and shards/ holds shard-NNNNN.jsonl plus
manifest.json. Set EOT_INDEX_DIR to the directory above <crawl>/ (by default
~/.cache/docx-corpus/eot) to enumerate the shards without R2, as `corpus enumerate eot` does.
A run limited by --files or --row-groups marks its manifest incomplete, and the adapter refuses
it, so a sample never lets `corpus run` mark a crawl done.

--upload writes the shards, then manifest.json, to R2 under eot-index/v1/<crawl>/. It reads
R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME (default docx-corpus) and
CLOUDFLARE_ACCOUNT_ID or R2_ENDPOINT, and refuses a run limited by --files or --row-groups.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

BUCKET = "eotarchive"
REGION = "us-east-1"
INDEX_ROOT = f"{BUCKET}/eot-index/table/eot-main"
CRAWLS = ("EOT-2012", "EOT-2016", "EOT-2020", "EOT-2024")
SHARD_PREFIX = "eot-index/v1/"
SHARD_FORMAT = 1
MANIFEST = "manifest.json"

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
TIKA_OOXML = "application/x-tika-ooxml"
NOT_WORD = re.compile(r"excel|xls|spreadsheet|powerpoint|ppt|presentation", re.IGNORECASE)

MASK_COLUMNS = ["fetch_status", "content_mime_type", "content_mime_detected"]
ROW_COLUMNS = [
    "url",
    "fetch_time",
    "fetch_status",
    "content_digest",
    "content_mime_type",
    "content_mime_detected",
    "warc_filename",
    "warc_record_offset",
    "warc_record_length",
]


def is_docx_capture(status: Any, mime: Any, detected: Any) -> bool:
    if status != 200:
        return False
    if mime == DOCX or detected == DOCX:
        return True
    if detected != TIKA_OOXML:
        return False
    return not (isinstance(mime, str) and NOT_WORD.search(mime))


def digest_key(digest: str) -> str:
    value = digest.strip()
    if value.lower().startswith("sha1:"):
        value = value[5:]
    return value if ":" in value else value.upper()


def bucket_of(digest: str) -> int:
    return int(hashlib.sha1(digest_key(digest).encode()).hexdigest()[:8], 16)


def timestamp_of(value: Any) -> str | None:
    return value.strftime("%Y%m%d%H%M%S") if isinstance(value, datetime) else None


def cdx_record(row: dict[str, Any]) -> dict[str, str] | None:
    url, digest, filename = row.get("url"), row.get("content_digest"), row.get("warc_filename")
    offset, length = row.get("warc_record_offset"), row.get("warc_record_length")
    if not (isinstance(url, str) and isinstance(digest, str) and isinstance(filename, str)):
        return None
    if not (isinstance(offset, int) and isinstance(length, int)) or offset < 0 or length <= 0:
        return None
    record = {
        "url": url,
        "mime": row.get("content_mime_type") or "",
        "status": str(row.get("fetch_status")),
        "digest": digest,
        "offset": str(offset),
        "length": str(length),
        "filename": filename,
    }
    timestamp = timestamp_of(row.get("fetch_time"))
    if timestamp is not None:
        record["timestamp"] = timestamp
    detected = row.get("content_mime_detected")
    if isinstance(detected, str):
        record["mime-detected"] = detected
    return record


def shard_count(captures: int, shard_rows: int) -> int:
    return max(1, math.ceil(captures / shard_rows))


def shard_name(index: int) -> str:
    return f"shard-{index:05d}.jsonl"


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def index_files(s3: Any, crawl: str) -> list[str]:
    from pyarrow import fs

    infos = s3.get_file_info(fs.FileSelector(f"{INDEX_ROOT}/crawl={crawl}/"))
    return sorted(i.path for i in infos if i.path.endswith(".parquet"))


def candidate_mask(status: Any, mime: Any, detected: Any) -> Any:
    import pyarrow.compute as pc

    docx_like = pc.or_kleene(
        pc.or_kleene(pc.equal(mime, DOCX), pc.equal(detected, DOCX)),
        pc.equal(detected, TIKA_OOXML),
    )
    return pc.fill_null(pc.and_kleene(pc.equal(status, 200), docx_like), False)


def stage_file(s3: Any, path: str, staging: Path, row_groups: int | None) -> dict[str, int]:
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    name = path.rsplit("/", 1)[-1].removesuffix(".parquet")
    staged, stats_path = staging / f"{name}.parquet", staging / f"{name}.json"
    if staged.exists() and stats_path.exists():
        return json.loads(stats_path.read_text())

    rows: dict[str, list[Any]] = {k: [] for k in ("bucket", "key", "ts", "filename", "offset")}
    lines: list[str] = []
    stats = {"row_groups": 0, "scanned_rows": 0, "read_row_groups": 0, "captures": 0}
    with s3.open_input_file(path) as source:
        parquet = pq.ParquetFile(source, pre_buffer=True)
        total = parquet.metadata.num_row_groups
        for group in range(total if row_groups is None else min(total, row_groups)):
            stats["row_groups"] += 1
            masks = parquet.read_row_group(group, columns=MASK_COLUMNS)
            stats["scanned_rows"] += masks.num_rows
            maybe = candidate_mask(
                masks["fetch_status"], masks["content_mime_type"], masks["content_mime_detected"]
            )
            if not pc.any(maybe).as_py():
                continue
            stats["read_row_groups"] += 1
            for row in parquet.read_row_group(group, columns=ROW_COLUMNS).filter(maybe).to_pylist():
                if not is_docx_capture(
                    row["fetch_status"], row["content_mime_type"], row["content_mime_detected"]
                ):
                    continue
                record = cdx_record(row)
                if record is None:
                    continue
                rows["bucket"].append(bucket_of(record["digest"]))
                rows["key"].append(digest_key(record["digest"]))
                rows["ts"].append(record.get("timestamp", ""))
                rows["filename"].append(record["filename"])
                rows["offset"].append(int(record["offset"]))
                lines.append(json.dumps(record, ensure_ascii=False))
    stats["captures"] = len(lines)

    table = pa.table(
        {
            "bucket": pa.array(rows["bucket"], pa.int64()),
            "key": pa.array(rows["key"], pa.string()),
            "ts": pa.array(rows["ts"], pa.string()),
            "filename": pa.array(rows["filename"], pa.string()),
            "offset": pa.array(rows["offset"], pa.int64()),
            "line": pa.array(lines, pa.string()),
        }
    )
    partial = staged.with_suffix(".parquet.partial")
    pq.write_table(table, partial)
    partial.replace(staged)
    stats_path.write_text(json.dumps(stats))
    return stats


def write_shards(staging: Path, shards: Path, shard_rows: int) -> list[str]:
    import duckdb

    glob = str(staging / "*.parquet").replace("'", "''")
    con = duckdb.connect()
    found = con.execute(f"SELECT count(*) FROM read_parquet('{glob}')").fetchone()
    captures = found[0] if found else 0
    count = shard_count(captures, shard_rows)
    names = [shard_name(i) for i in range(count)]
    shards.mkdir(parents=True, exist_ok=True)
    for old in shards.glob("shard-*.jsonl"):
        old.unlink()
    for name in names:
        (shards / name).write_text("")
    if captures == 0:
        return names

    cursor = con.execute(
        f"SELECT bucket % {count} AS shard, line FROM read_parquet('{glob}') "
        'ORDER BY shard, key, ts, filename, "offset"'
    )
    current, pending = -1, []

    def flush() -> None:
        if pending:
            (shards / shard_name(current)).write_text("".join(pending))

    while batch := cursor.fetchmany(10_000):
        for shard, line in batch:
            if shard != current:
                flush()
                current, pending = shard, []
            pending.append(line + "\n")
    flush()
    return names


def r2_client() -> tuple[Any, str]:
    import boto3

    key, secret = os.environ.get("R2_ACCESS_KEY_ID"), os.environ.get("R2_SECRET_ACCESS_KEY")
    account, endpoint = os.environ.get("CLOUDFLARE_ACCOUNT_ID"), os.environ.get("R2_ENDPOINT")
    if not key or not secret or not (account or endpoint):
        sys.exit(
            "--upload needs R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and CLOUDFLARE_ACCOUNT_ID "
            "or R2_ENDPOINT"
        )
    client = boto3.client(
        "s3",
        endpoint_url=endpoint or f"https://{account}.r2.cloudflarestorage.com",
        aws_access_key_id=key,
        aws_secret_access_key=secret,
        region_name="auto",
    )
    return client, os.environ.get("R2_BUCKET_NAME") or "docx-corpus"


def upload(shards: Path, crawl: str, names: list[str]) -> None:
    client, bucket = r2_client()
    prefix = f"{SHARD_PREFIX}{crawl}/"
    client.delete_object(Bucket=bucket, Key=prefix + MANIFEST)
    for name in [*names, MANIFEST]:
        client.put_object(Bucket=bucket, Key=prefix + name, Body=(shards / name).read_bytes())
        log(f"uploaded {prefix}{name}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[1] if __doc__ else None)
    parser.add_argument("crawl", choices=CRAWLS)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--shard-rows", type=int, default=5000)
    parser.add_argument("--files", type=int, help="read only the first N index files")
    parser.add_argument("--row-groups", type=int, help="read only the first N row groups of each")
    parser.add_argument("--upload", action="store_true")
    args = parser.parse_args(argv)
    limited = args.files is not None or args.row_groups is not None
    if args.upload and limited:
        parser.error("--upload needs the whole index, so it refuses --files and --row-groups")

    from pyarrow import fs

    out = args.out or Path.home() / ".cache" / "docx-corpus" / "eot" / args.crawl
    staging = out / ("staging-partial" if limited else "staging")
    shards = out / "shards"
    staging.mkdir(parents=True, exist_ok=True)
    if limited:
        for old in staging.glob("*"):
            old.unlink()

    s3 = fs.S3FileSystem(anonymous=True, region=REGION)
    files = index_files(s3, args.crawl)[: args.files]
    log(f"{args.crawl}: {len(files)} index files")

    def stage(path: str) -> dict[str, int]:
        stats = stage_file(s3, path, staging, args.row_groups)
        log(f"{path.rsplit('/', 1)[-1]}: {stats}")
        return stats

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        staged = list(pool.map(stage, files))

    (shards / MANIFEST).unlink(missing_ok=True)
    names = write_shards(staging, shards, args.shard_rows)
    manifest = {
        "crawl": args.crawl,
        "format": SHARD_FORMAT,
        "prepared_at": datetime.now(UTC).strftime("%Y-%m-%d"),
        "complete": not limited,
        "index_files": len(files),
        **{k: sum(s[k] for s in staged) for k in ("row_groups", "read_row_groups")},
        **{k: sum(s[k] for s in staged) for k in ("scanned_rows", "captures")},
        "shards": names,
    }
    (shards / MANIFEST).write_text(json.dumps(manifest, indent=1) + "\n")
    log(json.dumps({k: v for k, v in manifest.items() if k != "shards"}))
    log(f"wrote {len(names)} shards to {shards}")
    if args.upload:
        upload(shards, args.crawl, names)
    return 0


if __name__ == "__main__":
    sys.exit(main())
