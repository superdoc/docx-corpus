"""
Archive a table nothing reads any more to a Parquet file, and check a file against the table.

The table is read in primary-key order, in batches, and written to <output> with zstd
compression. --verify reads the table again and compares it with the file row by row, so run
it right before dropping the table.

Usage:
  uv run --project ml --no-default-groups python -I ml/archive-table.py document_corrections \\
      archive/document_corrections.parquet
  uv run --project ml --no-default-groups python -I ml/archive-table.py document_corrections \\
      archive/document_corrections.parquet --verify

Then keep the file somewhere other than the database, such as R2:
  bunx wrangler r2 object put docx-corpus/archive/document_corrections.parquet \\
      --file archive/document_corrections.parquet --remote
"""

import argparse
import hashlib
import os
import sys
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path

import psycopg2
import pyarrow as pa
import pyarrow.parquet as pq
from dotenv import load_dotenv
from psycopg2 import sql

load_dotenv(Path(__file__).parent.parent / ".env")

PRIMARY_KEYS = {"document_corrections": "raw_id", "document_fonts": "document_id"}

ARROW_TYPES = {
    "text": pa.string(),
    "character varying": pa.string(),
    "bigint": pa.int64(),
    "timestamp with time zone": pa.timestamp("us", tz="UTC"),
    "_text": pa.list_(pa.string()),
}


class Mismatch(Exception):
    pass


def connect(database_url: str):
    conn = psycopg2.connect(database_url)
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute("SET TIME ZONE 'UTC'")
    return conn


def table_schema(conn, table: str) -> pa.Schema:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT column_name, data_type, udt_name, is_nullable = 'YES'
            FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = %s
            ORDER BY ordinal_position
            """,
            (table,),
        )
        columns = cur.fetchall()
    if not columns:
        raise SystemExit(f"table {table} does not exist")
    fields = []
    for name, data_type, udt_name, nullable in columns:
        arrow_type = ARROW_TYPES.get(udt_name if data_type == "ARRAY" else data_type)
        if arrow_type is None:
            raise SystemExit(
                f"{table}.{name} has type {data_type}, which this script can't archive"
            )
        fields.append(pa.field(name, arrow_type, nullable=nullable))
    return pa.schema(fields, metadata={"table": table})


def table_rows(conn, table: str, names: list[str], batch_size: int) -> Iterator[list[dict]]:
    key = PRIMARY_KEYS[table]
    columns = sql.SQL(", ").join(map(sql.Identifier, names))
    first = sql.SQL("SELECT {cols} FROM {table} ORDER BY {key} LIMIT %s")
    after = sql.SQL("SELECT {cols} FROM {table} WHERE {key} > %s ORDER BY {key} LIMIT %s")
    parts = {"cols": columns, "table": sql.Identifier(table), "key": sql.Identifier(key)}
    with conn.cursor() as cur:
        cur.execute(first.format(**parts), (batch_size,))
        while rows := [dict(zip(names, row, strict=True)) for row in cur.fetchall()]:
            yield rows
            cur.execute(after.format(**parts), (rows[-1][key], batch_size))


def positive_int(value: str) -> int:
    n = int(value)
    if n < 1:
        raise argparse.ArgumentTypeError(f"must be a positive integer, got {value}")
    return n


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def archive(conn, table: str, output: Path, batch_size: int) -> int:
    schema = table_schema(conn, table)
    schema = schema.with_metadata(
        {**(schema.metadata or {}), b"exported_at": datetime.now(UTC).isoformat()}
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    partial = output.with_name(output.name + ".partial")
    count = 0
    with pq.ParquetWriter(partial, schema, compression="zstd") as writer:
        for rows in table_rows(conn, table, schema.names, batch_size):
            writer.write_table(pa.Table.from_pylist(rows, schema=schema))
            count += len(rows)
    os.replace(partial, output)
    return count


def verify(conn, table: str, path: Path, batch_size: int) -> int:
    schema = table_schema(conn, table)
    archived = pq.ParquetFile(path)
    if archived.schema_arrow.remove_metadata() != schema.remove_metadata():
        raise Mismatch(f"{path} has columns {archived.schema_arrow.names}, not {schema.names}")
    key = PRIMARY_KEYS[table]

    def from_file() -> Iterator[dict]:
        for batch in archived.iter_batches(batch_size=batch_size):
            yield from batch.to_pylist()

    def from_table() -> Iterator[dict]:
        for rows in table_rows(conn, table, schema.names, batch_size):
            yield from rows

    count = 0
    file_rows = from_file()
    for row in from_table():
        stored = next(file_rows, None)
        if stored is None:
            raise Mismatch(f"{path} ends before {key} {row[key]}")
        if stored != row:
            column = next(name for name in schema.names if stored[name] != row[name])
            raise Mismatch(f"{key} {row[key]}: {column} is {stored[column]!r} in {path}")
        count += 1
    extra = next(file_rows, None)
    if extra is not None:
        raise Mismatch(f"{path} has {key} {extra[key]}, which the table does not")
    return count


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Archive a table to Parquet, or check an archive.")
    parser.add_argument("table", choices=sorted(PRIMARY_KEYS))
    parser.add_argument("output", type=Path)
    parser.add_argument("--verify", action="store_true", help="compare the file with the table")
    parser.add_argument("--batch-size", type=positive_int, default=10_000)
    args = parser.parse_args(argv)
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set", file=sys.stderr)
        return 2
    conn = connect(database_url)
    try:
        if args.verify:
            try:
                count = verify(conn, args.table, args.output, args.batch_size)
            except Mismatch as e:
                print(f"{args.output} does not match {args.table}: {e}", file=sys.stderr)
                return 1
            print(f"{args.output} matches all {count:,} rows of {args.table}.")
        else:
            count = archive(conn, args.table, args.output, args.batch_size)
            print(f"Wrote {count:,} rows of {args.table} to {args.output}.")
        size = args.output.stat().st_size
        print(f"{args.output}: {size:,} bytes, sha256 {file_sha256(args.output)}")
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
