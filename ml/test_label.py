"""
stdlib unittest tests for label.py's database writes. The database test runs
only when TEST_DATABASE_URL is set; it inserts and deletes its own rows.

Run with:
  uv run --project ml --locked python -I ml/test_label.py
"""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import psycopg2

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import common  # noqa: E402
import label  # noqa: E402

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL")
TAXONOMY = common.load_taxonomy()


def record(doc_id: str, model: str, **fields) -> dict:
    return {
        "id": doc_id,
        "document_type": "legal",
        "document_topic": "finance",
        "type_confidence": 0.9,
        "topic_confidence": 0.7,
        "confidence": 0.7,
        "reasoning": "A lease.",
        "model": model,
        "taxonomy_version": TAXONOMY["version"],
        "prompt_sha256": label.prompt_sha256(TAXONOMY),
        **fields,
    }


class LabelerTests(unittest.TestCase):
    def test_the_labeler_is_the_model_with_this_prompt_and_taxonomy(self):
        labeler = label.llm_labeler(TAXONOMY, "claude-haiku-4-5")
        self.assertEqual(labeler.name, "claude-haiku-4-5")
        self.assertEqual(labeler.taxonomy_version, TAXONOMY["version"])
        self.assertEqual(labeler.input_view, "first_2000_chars")
        assert labeler.config is not None
        self.assertRegex(labeler.config["prompt_sha256"], "^[0-9a-f]{64}$")

    def test_only_the_models_labels_are_recorded(self):
        results = [
            record("a", "claude-haiku-4-5"),
            record("b", "claude-sonnet-4", reasoning=""),
            record("c", "claude-haiku-4-5", prompt_sha256="0" * 64),
            record("d", "claude-haiku-4-5", taxonomy_version="1.0.0"),
        ]
        self.assertEqual(
            label.db_labels(results, label.llm_labeler(TAXONOMY, "claude-haiku-4-5")),
            [
                {
                    "id": "a",
                    "document_type": "legal",
                    "document_topic": "finance",
                    "type_confidence": 0.9,
                    "topic_confidence": 0.7,
                    "confidence": 0.7,
                    "rationale": "A lease.",
                }
            ],
        )
        sonnet = label.llm_labeler(TAXONOMY, "claude-sonnet-4")
        self.assertIsNone(label.db_labels(results, sonnet)[0]["rationale"])

    def test_another_models_later_label_does_not_hide_the_models_label(self):
        results = [
            record("a", "claude-haiku-4-5", document_type="forms"),
            record("a", "claude-haiku-4-5"),
            record("a", "claude-sonnet-4", document_type="forms"),
        ]
        labels = label.db_labels(results, label.llm_labeler(TAXONOMY, "claude-haiku-4-5"))
        self.assertEqual([(lb["id"], lb["document_type"]) for lb in labels], [("a", "legal")])


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class SaveToDbTests(unittest.TestCase):
    IDS = ("test-label-a", "test-label-b")
    MODEL = "test-label-model"

    def setUp(self):
        self.conn = psycopg2.connect(TEST_DATABASE_URL)
        self.conn.autocommit = True
        self.clear()
        with self.conn.cursor() as cur:
            for doc_id in self.IDS:
                cur.execute(
                    "INSERT INTO documents (id, source_url, crawl_id, status)"
                    " VALUES (%s, %s, 'CC-MAIN-TEST', 'uploaded')",
                    (doc_id, f"https://example.com/{doc_id}.docx"),
                )

    def clear(self):
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM documents WHERE id IN %s", (self.IDS,))

    def tearDown(self):
        self.clear()
        self.conn.close()

    def save(self, output: str) -> int:
        with (
            mock.patch.dict(os.environ, {"DATABASE_URL": TEST_DATABASE_URL or ""}),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            return label.save_to_db(TAXONOMY, self.MODEL, output)

    def test_labels_are_recorded_once_and_not_made_current(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = str(Path(tmp) / "labeled.jsonl")
            with open(output, "w") as f:
                f.write(json.dumps(record(self.IDS[0], self.MODEL)) + "\n")
                f.write(json.dumps(record(self.IDS[1], "another-model")) + "\n")
            self.assertEqual(self.save(output), 1)
            with open(output, "a") as f:
                f.write(json.dumps(record(self.IDS[1], self.MODEL)) + "\n")
            self.assertEqual(self.save(output), 1)
            self.assertEqual(self.save(output), 0)
        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT document_id, labeler, type_confidence, rationale, labeled_at IS NOT NULL"
                " FROM labels WHERE document_id IN %s ORDER BY document_id",
                (self.IDS,),
            )
            self.assertEqual(
                cur.fetchall(),
                [
                    (self.IDS[0], self.MODEL, 0.9, "A lease.", True),
                    (self.IDS[1], self.MODEL, 0.9, "A lease.", True),
                ],
            )
            cur.execute("SELECT classification_model FROM documents WHERE id IN %s", (self.IDS,))
            self.assertEqual(cur.fetchall(), [(None,), (None,)])


if __name__ == "__main__":
    unittest.main()
