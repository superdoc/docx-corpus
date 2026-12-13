"""
stdlib unittest tests for backfill_labels.py. They run only when
TEST_DATABASE_URL is set, in a schema of their own that they drop.

Run with:
  uv run --project ml --locked python -I ml/test_backfill_labels.py
"""

import os
import sys
import unittest
from pathlib import Path

import psycopg2

HERE = Path(__file__).resolve().parent
SCHEMA_SQL = HERE.parent / "db" / "schema.sql"
sys.path.insert(0, str(HERE))
import backfill_labels  # noqa: E402
import label_store  # noqa: E402

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL")
CLASSIFIER = "test-backfill-roberta"
LLM = "test-backfill-claude"
PREFIX = "test-backfill-"
IMPORTED = {"imported_from": "documents"}


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class BackfillTests(unittest.TestCase):
    SCHEMA = f"test_backfill_{os.getpid()}"

    @classmethod
    def connect(cls):
        return psycopg2.connect(TEST_DATABASE_URL, options=f"-c search_path={cls.SCHEMA}")

    @classmethod
    def setUpClass(cls):
        conn = cls.connect()
        try:
            with conn.cursor() as cur:
                cur.execute(f"CREATE SCHEMA {cls.SCHEMA}")
                cur.execute(SCHEMA_SQL.read_text())
            conn.commit()
        finally:
            conn.close()

    @classmethod
    def tearDownClass(cls):
        conn = psycopg2.connect(TEST_DATABASE_URL)
        try:
            with conn.cursor() as cur:
                cur.execute(f"DROP SCHEMA IF EXISTS {cls.SCHEMA} CASCADE")
            conn.commit()
        finally:
            conn.close()

    def setUp(self):
        self.conn = self.connect()
        self.conn.autocommit = True

    def tearDown(self):
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM documents")
        self.conn.close()

    def document(
        self, name, model=None, doc_type="legal", confidence=0.7, at=None, status="uploaded"
    ):
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO documents (id, source_url, crawl_id, status, document_type,"
                " document_topic, classification_confidence, classification_model, classified_at)"
                " VALUES (%s, %s, 'CC-MAIN-TEST', %s, %s, %s, %s, %s, %s)",
                (
                    PREFIX + name,
                    f"https://example.com/{name}.docx",
                    status,
                    doc_type if model else None,
                    "finance" if model else None,
                    confidence if model else None,
                    model,
                    at,
                ),
            )
        return PREFIX + name

    def fixtures(self):
        old = self.document("a-old", CLASSIFIER)
        timed = self.document("b-timed", CLASSIFIER, confidence=0.9, at="2026-01-02T00:00:00Z")
        llm = self.document("c-llm", LLM, doc_type="forms", status="duplicate")
        invalid = self.document("d-invalid", CLASSIFIER, confidence=1.5)
        self.document("e-unlabeled")
        relabeled = self.document("f-relabeled")
        with self.conn.cursor() as cur:
            label_store.write_labels(
                cur,
                label_store.Labeler(CLASSIFIER, "2.0.0"),
                [
                    {
                        "id": relabeled,
                        "document_type": "reports",
                        "document_topic": "finance",
                        "confidence": 0.5,
                    }
                ],
                current=True,
            )
        return old, timed, llm, invalid, relabeled

    def labels(self):
        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT document_id, labeler, taxonomy_version, type, topic, type_confidence,"
                " confidence, config, labeled_at"
                " FROM labels WHERE document_id LIKE %s ORDER BY document_id, id",
                (PREFIX + "%",),
            )
            return cur.fetchall()

    def backfill(self, apply, after=""):
        lines: list[str] = []
        conn = self.connect()
        try:
            imported = backfill_labels.backfill(conn, apply, 2, after, out=lines.append)
        finally:
            conn.close()
        return imported, "\n".join(lines)

    def test_a_dry_run_reports_and_writes_nothing(self):
        self.fixtures()
        before = self.labels()
        imported, printed = self.backfill(apply=False)
        self.assertEqual(imported, 0)
        self.assertRegex(printed, rf"{CLASSIFIER} +4 +2 +1 +2")
        self.assertRegex(printed, rf"{LLM} +1 +1 +0 +1")
        self.assertIn("Dry run: would import", printed)
        self.assertEqual(self.labels(), before)

    def test_documents_labels_are_imported_once(self):
        old, timed, llm, invalid, relabeled = self.fixtures()
        imported, _ = self.backfill(apply=True)
        self.assertEqual(imported, 3)
        rows = self.labels()
        imported_from = {"imported_from": "documents"}
        self.assertEqual(
            [row[:8] for row in rows],
            [
                (old, CLASSIFIER, "2.0.0", "legal", "finance", None, 0.7, imported_from),
                (timed, CLASSIFIER, "2.0.0", "legal", "finance", None, 0.9, imported_from),
                (llm, LLM, "2.0.0", "forms", "finance", None, 0.7, imported_from),
                (relabeled, CLASSIFIER, "2.0.0", "reports", "finance", None, 0.5, None),
            ],
        )
        self.assertEqual([row[8] is None for row in rows[:3]], [True, False, True])
        self.assertNotIn(invalid, [row[0] for row in rows])

        again, printed = self.backfill(apply=True)
        self.assertEqual(again, 0)
        self.assertIn("Nothing to import", printed)
        self.assertEqual(len(self.labels()), 4)

    def test_other_labels_do_not_hide_the_current_one(self):
        old = self.document("a-old", CLASSIFIER)
        llm = self.document("c-llm", LLM, doc_type="forms")
        with self.conn.cursor() as cur:
            label_store.record_new_labels(
                cur,
                label_store.Labeler(LLM, "2.0.0", config={"prompt_sha256": "x"}),
                [
                    {"id": old, "document_type": "reports", "document_topic": "finance"},
                    {"id": llm, "document_type": "legal", "document_topic": "finance"},
                ],
            )
        imported, _ = self.backfill(apply=True)
        self.assertEqual(imported, 2)
        self.assertEqual(
            [(row[0], row[1], row[3]) for row in self.labels() if row[7] == IMPORTED],
            [(old, CLASSIFIER, "legal"), (llm, LLM, "forms")],
        )

    def test_after_skips_documents_up_to_that_id(self):
        old, timed, *_ = self.fixtures()
        _, printed = self.backfill(apply=False, after=old)
        self.assertIn("would import 2 labels", printed)
        self.backfill(apply=True, after=old)
        imported = [row[0] for row in self.labels() if row[7]]
        self.assertNotIn(old, imported)
        self.assertIn(timed, imported)

    def test_removed_documents_are_not_imported(self):
        kept = self.document("a-kept", CLASSIFIER)
        removed = self.document("b-removed", CLASSIFIER)
        with self.conn.cursor() as cur:
            cur.execute(
                "UPDATE documents SET status = 'removed', removed_at = now(),"
                " removal_reason = 'Owner request' WHERE id = %s",
                (removed,),
            )
        imported, _ = self.backfill(apply=True)
        self.assertEqual(imported, 1)
        self.assertEqual([row[0] for row in self.labels()], [kept])


if __name__ == "__main__":
    unittest.main()
