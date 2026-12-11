"""
stdlib unittest tests for label_records (label.py's response handling).

Run with:
  python3 -I ml/test_label_records.py
"""

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from label_records import is_failure, label_record  # noqa: E402

TAXONOMY = json.loads((HERE / "taxonomy.json").read_text())
DOC = {
    "id": "abc123",
    "language": "en",
    "word_count": 812,
    "original_filename": "lease.docx",
    "source_url": "https://example.com/lease.docx",
}
MODEL = "claude-haiku-4-5"


def response(
    doc_type: object = "legal",
    topic: object = "finance",
    type_conf: object = 0.9,
    topic_conf: object = 0.7,
) -> str:
    return json.dumps(
        {
            "document_type": {"id": doc_type, "confidence": type_conf},
            "topic": {"id": topic, "confidence": topic_conf},
            "reasoning": "A lease agreement.",
        }
    )


class ValidResponseTests(unittest.TestCase):
    def test_valid_response_is_a_label_in_the_existing_format(self):
        record = label_record(DOC, response(), TAXONOMY, MODEL)
        self.assertEqual(
            record,
            {
                **DOC,
                "document_type": "legal",
                "document_topic": "finance",
                "type_confidence": 0.9,
                "topic_confidence": 0.7,
                "confidence": 0.7,
                "reasoning": "A lease agreement.",
                "model": MODEL,
            },
        )
        self.assertFalse(is_failure(record))

    def test_json_surrounded_by_prose_is_parsed(self):
        text = f"Here is the classification:\n```json\n{response()}\n```"
        record = label_record(DOC, text, TAXONOMY, MODEL)
        self.assertEqual(record["document_type"], "legal")
        self.assertFalse(is_failure(record))


class FailureTests(unittest.TestCase):
    def assert_failure(self, text, error_fragment):
        record = label_record(DOC, text, TAXONOMY, MODEL)
        self.assertTrue(is_failure(record))
        self.assertIn(error_fragment, record["error"])
        self.assertEqual(record["response"], text)
        self.assertEqual(record["id"], DOC["id"])
        for label_field in ("document_type", "document_topic", "confidence"):
            self.assertNotIn(label_field, record)

    def test_invalid_document_type(self):
        self.assert_failure(response(doc_type="memo"), "invalid document_type: 'memo'")

    def test_general_is_not_a_document_type(self):
        self.assert_failure(response(doc_type="general"), "invalid document_type: 'general'")

    def test_invalid_topic(self):
        self.assert_failure(response(topic="sports"), "invalid topic: 'sports'")

    def test_non_string_ids(self):
        self.assert_failure(response(doc_type=["legal"]), "invalid document_type")
        self.assert_failure(response(topic=None), "invalid topic")

    def test_unparsable_responses(self):
        for text in [
            "I cannot classify this document.",
            '{"document_type": {"id": "legal", "confidence": 0.9}, "topic": ',
            '{"document_type": {"id": "legal", "confidence": 0.9}}',
            '{"document_type": "legal", "topic": "finance"}',
            "[1, 2, 3]",
            response(type_conf="high"),
        ]:
            with self.subTest(text=text):
                self.assert_failure(text, "response")

    def test_confidence_outside_zero_to_one(self):
        self.assert_failure(response(type_conf=1.5), "confidence out of range")
        self.assert_failure(response(topic_conf=-0.1), "confidence out of range")
        self.assert_failure(response(type_conf=float("nan")), "confidence out of range")


class LegacyRecordTests(unittest.TestCase):
    def test_old_parse_failure_placeholder_is_a_failure(self):
        legacy = {
            **DOC,
            "document_type": "general",
            "document_topic": "general",
            "type_confidence": 0.0,
            "topic_confidence": 0.0,
            "confidence": 0.0,
            "reasoning": "Failed to parse LLM response",
            "model": MODEL,
        }
        self.assertTrue(is_failure(legacy))

    def test_real_label_with_zero_confidence_is_kept(self):
        record = label_record(DOC, response(type_conf=0.0), TAXONOMY, MODEL)
        self.assertEqual(record["confidence"], 0.0)
        self.assertFalse(is_failure(record))


if __name__ == "__main__":
    unittest.main()
