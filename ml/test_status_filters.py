"""
stdlib unittest tests that sample.py and evaluate.py read only published
documents: not removed, duplicate, retired, failed or private ones. They run only when
TEST_DATABASE_URL is set, each in a scratch schema built from db/schema.sql.

Run with:
  uv run --project ml --locked python -I ml/test_status_filters.py
"""

import contextlib
import io
import os
import sys
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import quote, urlsplit, urlunsplit

import psycopg2

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import evaluate  # noqa: E402
import sample  # noqa: E402

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL")
SCHEMA = f"test_status_filters_{os.getpid()}"

PUBLISHED = "a" * 64
PRIVATE = "e" * 64
UNPUBLISHED = {
    "removed": "b" * 64,
    "duplicate": "c" * 64,
    "failed": "d" * 64,
    "retired": "f" * 64,
    "uploaded": PRIVATE,
}


def url_with_search_path(url: str, schema: str) -> str:
    parts = urlsplit(url)
    option = "options=" + quote(f"-csearch_path={schema}")
    query = f"{parts.query}&{option}" if parts.query else option
    return urlunsplit(parts._replace(query=query))


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class StatusFilterTests(unittest.TestCase):
    def setUp(self):
        assert TEST_DATABASE_URL is not None
        self.conn = psycopg2.connect(TEST_DATABASE_URL)
        self.conn.autocommit = True
        with self.conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
            cur.execute(f"CREATE SCHEMA {SCHEMA}")
            cur.execute(f"SET search_path TO {SCHEMA}")
            cur.execute((HERE.parent / "db" / "schema.sql").read_text())
            for status, doc_id in [("uploaded", PUBLISHED), *UNPUBLISHED.items()]:
                visibility = "private" if doc_id == PRIVATE else "public"
                cur.execute(
                    """
                    INSERT INTO documents (
                        id, served_sha256, source_url, crawl_id, status, error_message,
                        removed_at, removal_reason, extracted_at, word_count, language,
                        document_type, document_topic, classification_confidence,
                        classification_model, visibility, canonical_id
                    ) VALUES (
                        %s, %s, %s, 'CC-MAIN-TEST', %s,
                        CASE %s WHEN 'failed'
                          THEN 'stored file is truncated: no end of central directory' END,
                        CASE %s WHEN 'removed' THEN NOW() END,
                        CASE %s WHEN 'removed' THEN 'test' END,
                        NOW(), 120, 'en', 'legal', 'general', 0.9, 'test-model', %s,
                        CASE %s WHEN 'retired' THEN %s END
                    )
                    """,
                    (
                        doc_id,
                        doc_id,
                        f"https://example.com/{doc_id[0]}.docx",
                        status,
                        status,
                        status,
                        status,
                        visibility,
                        status,
                        PUBLISHED,
                    ),
                )
        patched = mock.patch.dict(
            os.environ, {"DATABASE_URL": url_with_search_path(TEST_DATABASE_URL, SCHEMA)}
        )
        patched.start()
        self.addCleanup(patched.stop)

    def tearDown(self):
        with self.conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {SCHEMA} CASCADE")
        self.conn.close()

    def test_sample_draws_only_published_documents(self):
        docs = sample.get_documents_for_language("en", seed=42)
        self.assertEqual([d["id"] for d in docs], [PUBLISHED])

    def test_sample_counts_only_published_documents(self):
        self.assertEqual(sample.get_language_counts(["en"]), {"en": 1})

    def test_evaluate_counts_only_published_documents(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            evaluate.evaluate_corpus()
        report = out.getvalue()
        self.assertIn("Total documents: 1\n", report)
        self.assertIn("Extracted: 1\n", report)
        self.assertIn("Classified: 1 (100.0% of extracted)\n", report)
        self.assertIn("legal                       1  100.0%", report)
        self.assertIn("test-model: 1\n", report)

    def test_sample_exits_when_no_published_document_matches(self):
        argv = ["sample.py", "--languages", "ru", "--output", os.devnull]
        with (
            mock.patch.object(sys, "argv", argv),
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaises(SystemExit) as raised,
        ):
            sample.main()
        self.assertEqual(raised.exception.code, "No published, extracted documents in ru.")

    def test_evaluate_reports_languages_without_published_classifications(self):
        with self.conn.cursor() as cur:
            cur.execute(
                f"UPDATE {SCHEMA}.documents SET language = 'ru'"
                " WHERE status <> 'uploaded' OR visibility = 'private'"
            )
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            evaluate.evaluate_corpus(["ru"])
        self.assertIn("No classified documents in ru.", out.getvalue())


if __name__ == "__main__":
    unittest.main()
