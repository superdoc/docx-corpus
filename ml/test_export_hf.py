"""
stdlib unittest tests for the Hugging Face dataset card and rows that export-hf.py writes.
The row tests run only when TEST_DATABASE_URL is set; they insert and delete their own rows.

Run with:
  uv run --project ml python -I ml/test_export_hf.py
"""

import importlib.util
import os
import sys
import unittest
from pathlib import Path

import psycopg2
import yaml

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
spec = importlib.util.spec_from_file_location("export_hf", HERE / "export-hf.py")
assert spec and spec.loader
export_hf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(export_hf)

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL")


class SizeCategoryTest(unittest.TestCase):
    def test_counts_fall_in_hugging_face_buckets(self):
        cases = [
            (0, "n<1K"),
            (999, "n<1K"),
            (1_000, "1K<n<10K"),
            (99_999, "10K<n<100K"),
            (738_242, "100K<n<1M"),
            (1_000_000, "1M<n<10M"),
            (99_999_999, "10M<n<100M"),
            (100_000_000, "100M<n<1B"),
        ]
        for count, expected in cases:
            with self.subTest(count=count):
                self.assertEqual(export_hf.size_category(count), expected)


class DatasetCardTest(unittest.TestCase):
    card = export_hf.dataset_card(738_242, 76, 2027)

    def test_front_matter_is_valid_yaml(self):
        _, front_matter, _ = self.card.split("---\n", 2)
        metadata = yaml.safe_load(front_matter)
        self.assertEqual(metadata["license"], "odc-by")
        self.assertEqual(metadata["size_categories"], ["100K<n<1M"])

    def test_opens_by_crediting_superdoc(self):
        body = self.card.split("---\n", 2)[2]
        lines = [line for line in body.splitlines() if line]
        self.assertEqual(lines[0], "# docx-corpus")
        self.assertIn("SuperDoc", lines[1])

    def test_counts_come_from_the_export(self):
        self.assertIn("738,242 `.docx` files", self.card)
        self.assertIn("across 76 languages", self.card)

    def test_cites_the_export_year_and_credit_line(self):
        self.assertIn("year   = {2027},", self.card)
        self.assertIn("> docx-corpus by SuperDoc (https://docxcorp.us)", self.card)


def sha(c: str) -> str:
    return c * 64


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class ExportRowsTest(unittest.TestCase):
    """The export lists classified public uploaded documents with the SHA-256 of the bytes
    they serve."""

    DOCUMENTS = [
        (sha("1"), "uploaded", "legal"),
        (sha("2"), "duplicate", "legal"),
        (sha("3"), "uploaded", "forms"),
        (sha("4"), "uploaded", "forms"),
        (sha("6"), "uploaded", "reports"),
        (sha("7"), "uploaded", None),
        (sha("8"), "uploaded", "legal"),
        (sha("9"), "removed", "legal"),
        (sha("b"), "uploaded", "legal"),
        (sha("c"), "retired", "legal"),
    ]
    PRIVATE = (sha("b"),)
    SERVED = {sha("1"): sha("2"), sha("3"): sha("5"), sha("4"): sha("5"), sha("9"): sha("a")}
    IDS = tuple(doc[0] for doc in DOCUMENTS)

    def setUp(self):
        self.conn = psycopg2.connect(TEST_DATABASE_URL)
        self.conn.autocommit = True
        self.clear()
        with self.conn.cursor() as cur:
            for doc_id, status, doc_type in self.DOCUMENTS:
                cur.execute(
                    "INSERT INTO documents (id, source_url, crawl_id, status, document_type,"
                    " removed_at, removal_reason, served_sha256, canonical_id)"
                    " VALUES (%s, %s, 'CC-MAIN-TEST', %s, %s,"
                    " CASE WHEN %s = 'removed' THEN NOW() END,"
                    " CASE WHEN %s = 'removed' THEN 'Owner request' END, %s,"
                    " CASE WHEN %s = 'retired' THEN %s END)",
                    (
                        doc_id,
                        f"https://example.com/{doc_id}",
                        status,
                        doc_type,
                        status,
                        status,
                        doc_id,
                        status,
                        sha("1"),
                    ),
                )
            cur.execute(
                "UPDATE documents SET visibility = 'private' WHERE id IN %s", (self.PRIVATE,)
            )
            for raw_id, served_sha256 in self.SERVED.items():
                cur.execute(
                    "UPDATE documents SET served_sha256 = %s WHERE id = %s",
                    (served_sha256, raw_id),
                )

    def clear(self):
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM documents WHERE id IN %s", (self.IDS,))

    def tearDown(self):
        self.clear()
        self.conn.close()

    def rows(self, query: str) -> list[tuple]:
        with self.conn.cursor() as cur:
            cur.execute(query)
            return [row for row in cur.fetchall() if row[0] in self.IDS]

    def test_rows_carry_the_served_sha256(self):
        rows = self.rows(export_hf.EXPORT_QUERY)
        self.assertEqual(
            [(row[0][0], row[7][0]) for row in rows],
            [("1", "2"), ("3", "5"), ("4", "5"), ("6", "6"), ("8", "8")],
        )


if __name__ == "__main__":
    unittest.main()
