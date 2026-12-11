"""
stdlib unittest tests for classify.py's pending query, error handling, and text fetching.

Run with:
  uv run --project ml --locked python -I ml/test_classify.py
"""

import argparse
import contextlib
import io
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import classify  # noqa: E402
import common  # noqa: E402


class PendingQueryTests(unittest.TestCase):
    def test_pending_documents_need_the_minimum_words_or_characters(self):
        where = classify.pending_where(10)
        self.assertIn("AND word_count > 0", where)
        self.assertIn("AND (word_count >= 10 OR COALESCE(char_count, 0) >= 50)", where)
        self.assertNotIn("{", where)

    def test_too_short_documents_have_words_but_too_few_words_and_characters(self):
        where = classify.too_short_where(10)
        self.assertIn("AND word_count > 0", where)
        self.assertIn("AND NOT (word_count >= 10 OR COALESCE(char_count, 0) >= 50)", where)
        self.assertIn("classification_model IS NULL", where)

    def test_query_applies_languages_limit_and_min_words(self):
        query, params = classify.unclassified_query("id", ["en", "ru"], 2000, 25)
        self.assertIn("word_count >= 25", query)
        self.assertIn("language IN (%s,%s)", query)
        self.assertTrue(query.endswith("LIMIT %s"))
        self.assertEqual(params, ["en", "ru", 2000])

    def test_default_query_uses_the_default_minimum(self):
        query, params = classify.unclassified_query("id", None, None)
        self.assertIn(f"word_count >= {classify.DEFAULT_MIN_WORDS}", query)
        self.assertNotIn("LIMIT", query)
        self.assertEqual(params, [])

    def test_min_words_must_be_positive(self):
        with self.assertRaises(ValueError):
            classify.pending_where(0)

    def test_cli_rejects_non_positive_limit_and_min_words(self):
        for flag in ["--limit", "--min-words"]:
            argv = ["classify.py", "--models-dir", "m", flag, "0"]
            with (
                mock.patch.object(sys, "argv", argv),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as raised,
            ):
                classify.main()
            self.assertEqual(raised.exception.code, 2)


def fake_classify(texts, tokenizer, model, max_length, device):
    return [(model, 0.9) for _ in texts]


class ProcessBatchTests(unittest.TestCase):
    def run_batch(self, texts, errors):
        docs = [{"id": doc_id} for doc_id in ["a", "b", "c"]]
        with (
            mock.patch.object(classify, "fetch_texts", return_value=(texts, errors)),
            mock.patch.object(classify, "classify_batch", side_effect=fake_classify),
        ):
            return classify.process_batch(
                docs, None, "legal", None, "finance", 512, 2000, None, "model-v2"
            )

    def test_documents_whose_text_failed_or_was_empty_are_errors_not_labels(self):
        labels, errors = self.run_batch({"a": "A lease.", "c": ""}, {"b": "HTTP Error 404"})
        self.assertEqual(
            labels,
            [
                {
                    "id": "a",
                    "document_type": "legal",
                    "document_topic": "finance",
                    "confidence": 0.9,
                    "model": "model-v2",
                }
            ],
        )
        self.assertEqual(errors, {"b": "HTTP Error 404", "c": "extracted text is empty"})

    def test_a_batch_where_every_fetch_failed_has_no_labels(self):
        labels, errors = self.run_batch({}, {"a": "x", "b": "y", "c": "z"})
        self.assertEqual(labels, [])
        self.assertEqual(len(errors), 3)


class ExitOnErrorsTests(unittest.TestCase):
    def test_no_errors_returns(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            classify.exit_on_errors(0, [])
        self.assertEqual(out.getvalue(), "")

    def test_errors_print_the_count_and_a_few_examples_and_exit_1(self):
        examples = [f"doc{i}: HTTP Error 404: Not Found" for i in range(8)]
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as raised:
            classify.exit_on_errors(37, examples)
        self.assertEqual(raised.exception.code, 1)
        printed = out.getvalue()
        self.assertIn("37 documents could not be classified", printed)
        self.assertIn("doc4:", printed)
        self.assertNotIn("doc5:", printed)


class RunLocalTests(unittest.TestCase):
    def run_local(self, texts, errors):
        docs = [{"id": doc_id} for doc_id in ["a", "b", "c"]]
        stats = {"total": 3, "classified": 0, "remaining": 3, "too_short": 0}
        with tempfile.TemporaryDirectory() as models_dir:
            for task in ["document_type", "topic"]:
                (Path(models_dir) / task / "best").mkdir(parents=True)
            args = argparse.Namespace(
                models_dir=models_dir,
                min_words=10,
                languages=None,
                limit=None,
                batch_size=128,
                max_length=512,
                max_chars=2000,
                db_batch_size=500,
                dry_run=False,
            )
            with (
                mock.patch.object(classify, "load_classifier", return_value=(None, "label")),
                mock.patch.object(classify, "get_classification_stats", return_value=stats),
                mock.patch.object(classify, "get_unclassified_documents", return_value=docs),
                mock.patch.object(classify, "fetch_texts", return_value=(texts, errors)),
                mock.patch.object(classify, "classify_batch", side_effect=fake_classify),
                mock.patch.object(classify, "save_labels_to_db") as save,
                contextlib.redirect_stdout(io.StringIO()) as out,
                contextlib.redirect_stderr(io.StringIO()),
            ):
                try:
                    classify.run_local(args)
                    code = 0
                except SystemExit as e:
                    code = e.code
            return (
                code,
                [label["id"] for call in save.call_args_list for label in call.args[0]],
                out.getvalue(),
            )

    def test_a_failed_fetch_saves_the_other_labels_and_exits_1(self):
        code, saved, printed = self.run_local({"a": "A lease.", "c": "A memo."}, {"b": "HTTP 503"})
        self.assertEqual(code, 1)
        self.assertEqual(saved, ["a", "c"])
        self.assertIn("b: HTTP 503", printed)

    def test_a_run_without_failures_exits_0(self):
        code, saved, _ = self.run_local({"a": "A", "b": "B", "c": "C"}, {})
        self.assertEqual(code, 0)
        self.assertEqual(saved, ["a", "b", "c"])


class TextHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/extracted/present.txt":
            body = b"Hello world"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_error(404)

    def log_message(self, format, *args):
        pass


class FetchTextsTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), TextHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/extracted"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_failed_fetches_are_reported_with_their_url(self):
        with mock.patch.object(common, "TEXT_BASE_URL", self.base):
            texts, errors = common.fetch_texts(["present", "missing"], max_chars=5)
        self.assertEqual(texts, {"present": "Hello"})
        self.assertEqual(list(errors), ["missing"])
        self.assertIn(f"{self.base}/missing.txt", errors["missing"])
        self.assertIn("404", errors["missing"])

    def test_parallel_fetch_keeps_returning_empty_text_for_failures(self):
        with mock.patch.object(common, "TEXT_BASE_URL", self.base):
            texts = common.fetch_documents_text_parallel(["present", "missing"])
        self.assertEqual(texts, {"present": "Hello world", "missing": ""})


if __name__ == "__main__":
    unittest.main()
