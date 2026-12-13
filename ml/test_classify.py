"""
stdlib unittest tests for classify.py's pending query, error handling, text
fetching, and label writes. The label write tests run only when
TEST_DATABASE_URL is set, and refuse any database that is not local or
named with "test"; they insert and delete their own rows.

Run with:
  uv run --project ml --locked python -I ml/test_classify.py
"""

import argparse
import contextlib
import io
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import psycopg2
from psycopg2.extensions import parse_dsn

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import classify  # noqa: E402
import common  # noqa: E402
import label_store  # noqa: E402

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
TARGET_OVERRIDES = ("hostaddr", "service")


def database_url_for_tests():
    url = os.environ.get("TEST_DATABASE_URL")
    if not url:
        return None
    try:
        params = parse_dsn(url)
    except psycopg2.ProgrammingError:
        raise ValueError("TEST_DATABASE_URL is not a valid PostgreSQL connection string.") from None
    host = params.get("host", "")
    dbname = params.get("dbname", "")
    overridden = any(
        params.get(key) or os.environ.get(f"PG{key.upper()}") for key in TARGET_OVERRIDES
    )
    local = bool(host) and not overridden and all(h in LOCAL_HOSTS for h in host.split(","))
    if local or "test" in dbname.lower():
        return url
    raise ValueError(
        f"TEST_DATABASE_URL points at {host or 'the default host'}/"
        f"{dbname or 'the default database'}. The tests delete rows,"
        ' so use a local database or one whose name contains "test".'
    )


TEST_DATABASE_URL = database_url_for_tests()


class DatabaseUrlForTestsTests(unittest.TestCase):
    def url_for(self, value, env=None):
        with mock.patch.dict(os.environ):
            for key in TARGET_OVERRIDES:
                os.environ.pop(f"PG{key.upper()}", None)
            os.environ.update({"TEST_DATABASE_URL": value, **(env or {})})
            return database_url_for_tests()

    def test_unset_skips_the_database_tests(self):
        self.assertIsNone(self.url_for(""))

    def test_local_or_test_named_databases_are_allowed(self):
        for url in [
            "postgres://postgres:postgres@localhost:5432/docx_corpus",
            "postgres://u:p@127.0.0.1/docx_corpus",
            "postgres://u:p@[::1]:5432/docx_corpus",
            "postgres://u:p@db.example.com/docx_corpus_test",
            "postgres://u:p@db.example.com/%54EST",
            "host=localhost dbname=docx_corpus",
            "host=db.example.com dbname=docx_corpus_test",
        ]:
            self.assertEqual(self.url_for(url), url)

    def test_a_remote_database_without_test_in_its_name_is_refused(self):
        with self.assertRaisesRegex(ValueError, "db.example.com/docx_corpus"):
            self.url_for("postgres://u:p@db.example.com/docx_corpus?sslmode=require")

    def test_the_target_libpq_connects_to_is_checked(self):
        for url in [
            "postgres://localhost/docx_corpus?host=db.example.com",
            "postgres://db.example.com/test?dbname=docx_corpus",
            "postgres://localhost/docx_corpus?hostaddr=192.0.2.1",
            "host=localhost,db.example.com dbname=docx_corpus",
            "host=localhost service=production dbname=docx_corpus",
            "service=production application_name=test",
            "postgres:///docx_corpus",
        ]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                self.url_for(url)

    def test_libpq_environment_overrides_disqualify_a_local_host(self):
        for env in [{"PGHOSTADDR": "192.0.2.1"}, {"PGSERVICE": "production"}]:
            with self.subTest(env=env), self.assertRaises(ValueError):
                self.url_for("postgres://localhost/docx_corpus", env)

    def test_the_refusal_does_not_echo_credentials(self):
        for url in [
            "host=db.example.com dbname=corpus password=PLACEHOLDER",
            "postgres://u:PLACEHOLDER@db.example.com/corpus",
            "not a connection string PLACEHOLDER",
        ]:
            with self.subTest(url=url), self.assertRaises(ValueError) as refused:
                self.url_for(url)
            self.assertNotIn("PLACEHOLDER", str(refused.exception))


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

    def test_the_labeler_is_named_as_classification_model_was(self):
        train_config = {"base_model": "xlm-roberta-base", "taxonomy_version": "2.0.0"}
        labeler = classify.classifier_labeler(train_config, 512, 2000)
        self.assertEqual(labeler.name, "xlm-roberta-base-2.0.0")
        self.assertEqual(labeler.taxonomy_version, "2.0.0")
        self.assertEqual(labeler.input_view, "first_2000_chars")
        assert labeler.config is not None
        self.assertEqual(
            labeler.config["training_config_sha256"], label_store.sha256_json(train_config)
        )
        self.assertEqual(classify.classifier_labeler({}, 512, 2000).name, "unknown")

    def test_models_of_another_taxonomy_are_refused(self):
        labeler = classify.classifier_labeler({"taxonomy_version": "3.0.0"}, 512, 2000)
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            classify.check_taxonomy(labeler)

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
            return classify.process_batch(docs, None, "legal", None, "finance", 512, 2000, None)

    def test_documents_whose_text_failed_or_was_empty_are_errors_not_labels(self):
        labels, errors = self.run_batch({"a": "A lease.", "c": ""}, {"b": "HTTP Error 404"})
        self.assertEqual(
            labels,
            [
                {
                    "id": "a",
                    "document_type": "legal",
                    "document_topic": "finance",
                    "type_confidence": 0.9,
                    "topic_confidence": 0.9,
                    "confidence": 0.9,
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
                mock.patch.object(
                    classify, "save_labels_to_db", side_effect=lambda rows, *_, **__: len(rows)
                ) as save,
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


class TextBaseUrlTests(unittest.TestCase):
    def base_url(self, value: str) -> str:
        code = (
            f"import sys; sys.path.insert(0, {str(HERE)!r}); "
            "import common; print(common.TEXT_BASE_URL)"
        )
        env = {**os.environ, "EXTRACTED_TEXT_BASE_URL": value}
        result = subprocess.run(
            [sys.executable, "-I", "-c", code], env=env, capture_output=True, text=True, check=True
        )
        return result.stdout.strip()

    def test_defaults_to_the_public_site(self):
        self.assertEqual(self.base_url(""), "https://docxcorp.us/extracted")

    def test_extracted_text_base_url_overrides_it(self):
        self.assertEqual(
            self.base_url("http://localhost:9000/docx-corpus/extracted/"),
            "http://localhost:9000/docx-corpus/extracted",
        )


LABELER = label_store.Labeler(
    "test-classify-model", "2.0.0", "first_2000_chars", {"max_chars": 2000}
)


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class SaveLabelsTests(unittest.TestCase):
    IDS = ("test-classify-labeled", "test-classify-untouched")
    COPY = "test-classify-clean"

    def setUp(self):
        self.conn = psycopg2.connect(TEST_DATABASE_URL)
        self.conn.autocommit = True
        self.clear_fixtures()
        with self.conn.cursor() as cur:
            for doc_id in self.IDS:
                cur.execute(
                    "INSERT INTO documents (id, source_url, crawl_id, status, word_count)"
                    " VALUES (%s, %s, 'CC-MAIN-TEST', 'uploaded', 50)",
                    (doc_id, f"https://example.com/{doc_id}.docx"),
                )

    def clear_fixtures(self):
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM document_corrections WHERE raw_id IN %s", (self.IDS,))
            cur.execute("DELETE FROM documents WHERE id IN %s", ((*self.IDS, self.COPY),))

    def tearDown(self):
        self.clear_fixtures()
        self.conn.close()

    def test_batch_locks_shared_clean_copy_even_if_serving_commits_while_it_waits(self):
        with (
            ThreadPoolExecutor(max_workers=1) as pool,
            contextlib.closing(psycopg2.connect(TEST_DATABASE_URL)) as batch,
            batch.cursor() as reader,
            contextlib.closing(psycopg2.connect(TEST_DATABASE_URL)) as serving,
            serving.cursor() as writer,
        ):
            writer.execute(
                "INSERT INTO documents (id, source_url, crawl_id, status, document_type)"
                " VALUES (%s, 'https://example.org/c.docx', 'CC-MAIN-TEST', 'uploaded', 'legal')",
                (self.COPY,),
            )
            writer.execute(
                "INSERT INTO document_corrections (raw_id, corrected_id, status, served_at)"
                " VALUES (%s, %s, 'corrected', NOW()), (%s, %s, 'corrected', NULL)",
                (self.IDS[0], self.COPY, self.IDS[1], self.COPY),
            )
            # Wait until the batch is blocked so it cannot discover the copy by chance.
            batch_pid = batch.get_backend_pid()
            locking = pool.submit(
                reader.execute, label_store.LOCK_LABEL_ROWS, (list(reversed(self.IDS)),)
            )
            deadline = time.monotonic() + 2
            while True:
                writer.execute(
                    "SELECT pg_backend_pid() = ANY(pg_blocking_pids(%s))",
                    (batch_pid,),
                )
                if writer.fetchone() == (True,):
                    break
                if time.monotonic() > deadline:
                    self.fail("Classification did not wait for serving")
                time.sleep(0.005)
            serving.commit()
            locking.result()
            self.assertEqual(reader.fetchall(), [(self.COPY,), (self.IDS[0],), (self.IDS[1],)])

    def test_writing_labels_waits_for_serving(self):
        with (
            ThreadPoolExecutor(max_workers=1) as pool,
            contextlib.closing(psycopg2.connect(TEST_DATABASE_URL)) as batch,
            batch.cursor() as cur,
            contextlib.closing(psycopg2.connect(TEST_DATABASE_URL)) as serving,
            serving.cursor() as writer,
        ):
            writer.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended('docx-corpus:serving', 0))"
            )
            writing = pool.submit(
                label_store.write_labels, cur, LABELER, [self.label(self.IDS[0])], True
            )
            batch_pid = batch.get_backend_pid()
            deadline = time.monotonic() + 2
            while True:
                writer.execute(
                    "SELECT pg_backend_pid() = ANY(pg_blocking_pids(%s))",
                    (batch_pid,),
                )
                if writer.fetchone() == (True,):
                    break
                if time.monotonic() > deadline:
                    self.fail("Writing labels did not wait for serving")
                time.sleep(0.005)
            serving.commit()
            self.assertEqual(writing.result(), 1)

    def label(self, doc_id, document_type="legal", confidence=0.8):
        return {
            "id": doc_id,
            "document_type": document_type,
            "document_topic": "finance",
            "type_confidence": 0.9,
            "topic_confidence": confidence,
            "confidence": confidence,
        }

    def save(self, labels, labeler=LABELER):
        with mock.patch.dict(os.environ, {"DATABASE_URL": TEST_DATABASE_URL or ""}):
            return common.save_labels_to_db(labels, labeler)

    def query(self, sql, params=()):
        with self.conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall()

    def test_skips_a_copy_retired_while_inference_ran(self):
        with self.conn.cursor() as cur:
            cur.execute("UPDATE documents SET status = 'duplicate' WHERE id = %s", (self.IDS[0],))
        self.assertEqual(self.save([self.label(doc_id) for doc_id in self.IDS]), 1)
        self.assertEqual(
            self.query(
                "SELECT id, document_type FROM documents WHERE id IN %s ORDER BY id", (self.IDS,)
            ),
            [(self.IDS[0], None), (self.IDS[1], "legal")],
        )
        self.assertEqual(
            self.query("SELECT document_id FROM labels WHERE document_id IN %s", (self.IDS,)),
            [(self.IDS[1],)],
        )

    def test_a_copy_retired_by_its_raw_document_in_the_same_batch_is_not_labeled(self):
        self.assert_only_raw_document_labeled([self.IDS[0], self.COPY])

    def test_a_copy_labeled_before_its_raw_document_retires_it_is_not_labeled(self):
        self.assert_only_raw_document_labeled([self.COPY, self.IDS[0]])

    def assert_only_raw_document_labeled(self, batch: list[str]):
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO documents (id, source_url, crawl_id, status, document_type)"
                " VALUES (%s, 'https://example.org/c.docx', 'CC-MAIN-TEST', 'uploaded', 'legal')",
                (self.COPY,),
            )
            cur.execute(
                "INSERT INTO document_corrections (raw_id, corrected_id, status, served_at)"
                " VALUES (%s, %s, 'corrected', NOW())",
                (self.IDS[0], self.COPY),
            )
        self.assertEqual(self.save([self.label(doc_id) for doc_id in batch]), 1)
        self.assertEqual(
            self.query(
                "SELECT document_id FROM labels WHERE document_id IN %s",
                ((self.IDS[0], self.COPY),),
            ),
            [(self.IDS[0],)],
        )

    def test_labeling_a_document_records_when(self):
        self.assertEqual(self.save([self.label(self.IDS[0])]), 1)
        self.assertEqual(
            self.query(
                "SELECT id, document_type, classified_at > NOW() - interval '1 minute'"
                " FROM documents WHERE id IN %s ORDER BY id",
                (self.IDS,),
            ),
            [(self.IDS[0], "legal", True), (self.IDS[1], None, None)],
        )

    def test_a_label_is_recorded_with_its_labeler_and_made_current(self):
        self.save([self.label(self.IDS[0])])
        self.assertEqual(
            self.query(
                "SELECT labeler, taxonomy_version, type, topic, type_confidence,"
                " topic_confidence, confidence, input_view, config, labeled_at IS NOT NULL"
                " FROM labels WHERE document_id = %s",
                (self.IDS[0],),
            ),
            [
                (
                    "test-classify-model",
                    "2.0.0",
                    "legal",
                    "finance",
                    0.9,
                    0.8,
                    0.8,
                    "first_2000_chars",
                    {"max_chars": 2000},
                    True,
                )
            ],
        )
        self.assertEqual(
            self.query(
                "SELECT document_type, document_topic, classification_confidence,"
                " classification_model FROM documents WHERE id = %s",
                (self.IDS[0],),
            ),
            [("legal", "finance", 0.8, "test-classify-model")],
        )

    def test_relabeling_keeps_the_label_before(self):
        self.save([self.label(self.IDS[0], "legal")])
        self.save([self.label(self.IDS[0], "forms", 0.6)])
        self.assertEqual(
            self.query(
                "SELECT type, confidence FROM labels WHERE document_id = %s ORDER BY id",
                (self.IDS[0],),
            ),
            [("legal", 0.8), ("forms", 0.6)],
        )
        self.assertEqual(
            self.query("SELECT document_type FROM documents WHERE id = %s", (self.IDS[0],)),
            [("forms",)],
        )

    def test_labels_of_another_taxonomy_cannot_become_current(self):
        labeler = label_store.Labeler("test-classify-model", "3.0.0")
        with self.assertRaisesRegex(ValueError, "taxonomy 2.0.0, not 3.0.0"):
            self.save([self.label(self.IDS[0])], labeler)
        self.assertEqual(
            self.query("SELECT 1 FROM labels WHERE document_id = %s", (self.IDS[0],)), []
        )


if __name__ == "__main__":
    unittest.main()
