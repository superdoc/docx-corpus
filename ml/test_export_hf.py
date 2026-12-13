"""
stdlib unittest tests for the Hugging Face dataset card and rows that export-hf.py writes.
The row tests run only when TEST_DATABASE_URL is set; they insert and delete their own rows.

Run with:
  uv run --project ml python -I ml/test_export_hf.py
"""

import importlib.util
import os
import unittest
from pathlib import Path

import psycopg2
import yaml

spec = importlib.util.spec_from_file_location(
    "export_hf", Path(__file__).resolve().parent / "export-hf.py"
)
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
    """The export reads served_sha256 and gives the rows the document_corrections join gave."""

    QUERY_BEFORE_SERVED_SHA256 = """
        SELECT d.id, d.original_filename, d.document_type, d.document_topic,
               d.language, d.word_count, d.classification_confidence,
               COALESCE(c.corrected_id, d.id)
        FROM documents d
        LEFT JOIN document_corrections c
          ON c.raw_id = d.id AND c.status = 'corrected' AND c.served_at IS NOT NULL
        WHERE d.status = 'uploaded' AND d.document_type IS NOT NULL
        ORDER BY d.id
    """

    DOCUMENTS = [
        (sha("1"), "uploaded", "legal"),
        (sha("2"), "duplicate", "legal"),
        (sha("3"), "uploaded", "forms"),
        (sha("4"), "uploaded", "forms"),
        (sha("6"), "uploaded", "reports"),
        (sha("7"), "uploaded", None),
        (sha("8"), "uploaded", "legal"),
        (sha("9"), "removed", "legal"),
    ]
    CORRECTIONS = [
        (sha("1"), sha("2"), "corrected", True),
        (sha("3"), sha("5"), "corrected", True),
        (sha("4"), sha("5"), "corrected", True),
        (sha("6"), None, "already_clean", False),
        (sha("7"), None, "skipped", False),
        (sha("9"), sha("a"), "corrected", True),
    ]
    IDS = tuple(doc[0] for doc in DOCUMENTS)

    def setUp(self):
        self.conn = psycopg2.connect(TEST_DATABASE_URL)
        self.conn.autocommit = True
        self.clear()
        with self.conn.cursor() as cur:
            for doc_id, status, doc_type in self.DOCUMENTS:
                cur.execute(
                    "INSERT INTO documents (id, source_url, crawl_id, status, document_type,"
                    " removed_at, removal_reason, served_sha256)"
                    " VALUES (%s, %s, 'CC-MAIN-TEST', %s, %s,"
                    " CASE WHEN %s = 'removed' THEN NOW() END,"
                    " CASE WHEN %s = 'removed' THEN 'Owner request' END, %s)",
                    (
                        doc_id,
                        f"https://example.com/{doc_id}",
                        status,
                        doc_type,
                        status,
                        status,
                        doc_id,
                    ),
                )
            for raw_id, corrected_id, status, served in self.CORRECTIONS:
                cur.execute(
                    "INSERT INTO document_corrections (raw_id, corrected_id, status, served_at)"
                    " VALUES (%s, %s, %s, CASE WHEN %s THEN NOW() END)",
                    (raw_id, corrected_id, status, served),
                )
                if served:
                    cur.execute(
                        "UPDATE documents SET served_sha256 = %s WHERE id = %s",
                        (corrected_id, raw_id),
                    )

    def clear(self):
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM document_corrections WHERE raw_id IN %s", (self.IDS,))
            cur.execute("DELETE FROM documents WHERE id IN %s", (self.IDS,))

    def tearDown(self):
        self.clear()
        self.conn.close()

    def rows(self, query: str) -> list[tuple]:
        with self.conn.cursor() as cur:
            cur.execute(query)
            return [row for row in cur.fetchall() if row[0] in self.IDS]

    def test_rows_match_the_corrections_join(self):
        rows = self.rows(export_hf.EXPORT_QUERY)
        self.assertEqual(rows, self.rows(self.QUERY_BEFORE_SERVED_SHA256))
        self.assertEqual(
            [(row[0][0], row[7][0]) for row in rows],
            [("1", "2"), ("3", "5"), ("4", "5"), ("6", "6"), ("8", "8")],
        )


if __name__ == "__main__":
    unittest.main()
