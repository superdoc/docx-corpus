"""
stdlib unittest tests for archive-table.py. They need TEST_DATABASE_URL, where they create the
tables they archive in a schema of their own.

Run with:
  uv run --project ml python -I ml/test_archive_table.py
"""

import contextlib
import importlib.util
import io
import os
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

import psycopg2
import pyarrow.parquet as pq
from psycopg2.extensions import make_dsn

spec = importlib.util.spec_from_file_location(
    "archive_table", Path(__file__).resolve().parent / "archive-table.py"
)
assert spec and spec.loader
archive_table = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive_table)

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL")
SERVED_AT = datetime(2026, 5, 20, 12, 30, 15, 123456, tzinfo=UTC)
SCHEMA = f"archive_test_{os.getpid()}"

TABLES = """
CREATE TABLE document_corrections (
    raw_id TEXT PRIMARY KEY,
    corrected_id TEXT,
    status TEXT NOT NULL,
    reason TEXT,
    raw_file_size_bytes BIGINT,
    corrected_file_size_bytes BIGINT,
    correction_type TEXT NOT NULL DEFAULT 'warc_trailing_crlf',
    inspected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    corrected_at TIMESTAMPTZ,
    served_at TIMESTAMPTZ
);
CREATE TABLE document_fonts (
    document_id VARCHAR(255) PRIMARY KEY,
    primary_font TEXT,
    theme_minor_font TEXT,
    theme_major_font TEXT,
    declared_fonts TEXT[],
    scan_status TEXT NOT NULL,
    scan_error TEXT,
    scanned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
"""


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class ArchiveTableTest(unittest.TestCase):
    def setUp(self):
        self.dsn = make_dsn(TEST_DATABASE_URL, options=f"-c search_path={SCHEMA}")
        self.conn = psycopg2.connect(self.dsn)
        self.conn.autocommit = True
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "archive" / "corrections.parquet"
        with self.conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
            cur.execute(f"CREATE SCHEMA {SCHEMA}")
            cur.execute(TABLES)
            for n in range(5):
                cur.execute(
                    "INSERT INTO document_corrections (raw_id, corrected_id, status, reason,"
                    " raw_file_size_bytes, corrected_file_size_bytes, served_at)"
                    " VALUES (%s, %s, %s, %s, %s, %s, %s)",
                    (
                        f"{n}" * 64,
                        None if n == 3 else f"{n + 5}" * 64,
                        "already_clean" if n == 3 else "corrected",
                        "it's fine" if n == 3 else None,
                        5_000_000_000 + n,
                        None if n == 3 else 4_999_999_996 + n,
                        None if n == 3 else SERVED_AT,
                    ),
                )
            cur.execute(
                "INSERT INTO document_fonts (document_id, primary_font, declared_fonts,"
                " scan_status) VALUES (%s, 'Calibri', %s, 'ok'), (%s, NULL, NULL, 'missing')",
                ("a" * 64, ["Calibri", "Times New Roman"], "b" * 64),
            )

    def tearDown(self):
        with self.conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
        self.conn.close()
        self.dir.cleanup()

    def run_script(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, {"DATABASE_URL": self.dsn}),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = archive_table.main(list(args))
        return code, out.getvalue(), err.getvalue()

    def test_writes_every_row_in_key_order_and_the_file_matches(self):
        code, out, _ = self.run_script("document_corrections", str(self.path), "--batch-size", "2")
        self.assertEqual(code, 0)
        self.assertIn("Wrote 5 rows of document_corrections", out)
        rows = pq.read_table(self.path).to_pylist()
        self.assertEqual([row["raw_id"][0] for row in rows], ["0", "1", "2", "3", "4"])
        self.assertEqual(rows[0]["raw_file_size_bytes"], 5_000_000_000)
        self.assertEqual(rows[0]["served_at"], SERVED_AT)
        self.assertEqual(rows[3]["corrected_id"], None)
        self.assertFalse(self.path.with_name("corrections.parquet.partial").exists())
        code, out, _ = self.run_script(
            "document_corrections", str(self.path), "--verify", "--batch-size", "3"
        )
        self.assertEqual(
            (code, out.splitlines()[0]),
            (0, f"{self.path} matches all 5 rows of document_corrections."),
        )

    def test_verify_names_the_first_row_that_differs(self):
        self.run_script("document_corrections", str(self.path))
        with self.conn.cursor() as cur:
            cur.execute(
                "UPDATE document_corrections SET reason = 'changed' WHERE raw_id = %s", ("1" * 64,)
            )
        code, _, err = self.run_script("document_corrections", str(self.path), "--verify")
        self.assertEqual(code, 1)
        self.assertIn(f"raw_id {'1' * 64}: reason is None", err)

    def test_verify_notices_rows_added_or_removed(self):
        self.run_script("document_corrections", str(self.path))
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM document_corrections WHERE raw_id = %s", ("4" * 64,))
        code, _, err = self.run_script("document_corrections", str(self.path), "--verify")
        self.assertEqual(code, 1)
        self.assertIn(f"has raw_id {'4' * 64}, which the table does not", err)
        self.run_script("document_corrections", str(self.path))
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO document_corrections (raw_id, status) VALUES (%s, 'error')",
                ("4" * 64,),
            )
        code, _, err = self.run_script("document_corrections", str(self.path), "--verify")
        self.assertEqual(code, 1)
        self.assertIn(f"ends before raw_id {'4' * 64}", err)

    def test_an_empty_key_is_archived_and_checked(self):
        with self.conn.cursor() as cur:
            cur.execute("INSERT INTO document_corrections (raw_id, status) VALUES ('', 'error')")
        self.run_script("document_corrections", str(self.path), "--batch-size", "2")
        self.assertEqual(pq.read_table(self.path).num_rows, 6)
        with self.conn.cursor() as cur:
            cur.execute("UPDATE document_corrections SET reason = 'x' WHERE raw_id = ''")
        self.assertEqual(self.run_script("document_corrections", str(self.path), "--verify")[0], 1)

    def test_refuses_a_batch_size_below_one(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            archive_table.main(["document_corrections", str(self.path), "--batch-size", "0"])
        self.assertFalse(self.path.exists())

    def test_archives_font_lists(self):
        path = Path(self.dir.name) / "fonts.parquet"
        self.assertEqual(self.run_script("document_fonts", str(path))[0], 0)
        rows = pq.read_table(path).to_pylist()
        self.assertEqual(rows[0]["declared_fonts"], ["Calibri", "Times New Roman"])
        self.assertEqual(rows[1]["declared_fonts"], None)
        self.assertEqual(self.run_script("document_fonts", str(path), "--verify")[0], 0)


if __name__ == "__main__":
    unittest.main()
