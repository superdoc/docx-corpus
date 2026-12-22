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
import json
import os
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import psycopg2
import torch
from psycopg2.extensions import parse_dsn

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import classify  # noqa: E402
import common  # noqa: E402
import label_store  # noqa: E402
import test_stored_text  # noqa: E402
import train  # noqa: E402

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


class FakePrivateStore(classify.TextStore):
    def __init__(self, texts, errors=None):
        super().__init__(None, "corpus")
        self.texts = texts
        self.errors = errors or {}
        self.asked: list[str] = []

    def fetch_texts(self, docs, max_chars=2000, max_workers=20):
        doc_ids = [doc_id for doc_id, _, _ in docs]
        self.asked.extend(doc_ids)
        return (
            {d: self.texts[d][:max_chars] for d in doc_ids if d in self.texts},
            {d: self.errors[d] for d in doc_ids if d in self.errors},
        )


def public_and_private_docs():
    return [
        {"id": "pub", "visibility": "public"},
        {"id": "priv", "visibility": "private"},
        {"id": "gone", "visibility": "private"},
    ]


class FetchBatchTextsTests(unittest.TestCase):
    def test_public_text_comes_from_fetch_texts_and_private_text_from_the_store(self):
        store = FakePrivateStore({"priv": "Private text"}, {"gone": "TextNotFound: no text"})
        with mock.patch.object(
            classify, "fetch_texts", return_value=({"pub": "Public text"}, {})
        ) as public:
            texts, errors = classify.fetch_batch_texts(public_and_private_docs(), 7, store)
        public.assert_called_once_with(["pub"], max_chars=7)
        self.assertEqual(store.asked, ["priv", "gone"])
        self.assertEqual(texts, {"pub": "Public text", "priv": "Private"})
        self.assertEqual(errors, {"gone": "TextNotFound: no text"})

    def test_a_batch_of_public_documents_needs_no_store(self):
        docs = [{"id": "pub", "visibility": "public"}]
        with mock.patch.object(classify, "fetch_texts", return_value=({"pub": "P"}, {})):
            self.assertEqual(classify.fetch_batch_texts(docs, 10, None), ({"pub": "P"}, {}))

    def test_a_batch_of_private_documents_never_fetches_public_text(self):
        store = FakePrivateStore({"priv": "Private text", "gone": "Also private"})
        docs = public_and_private_docs()[1:]
        with mock.patch.object(classify, "fetch_texts") as public:
            texts, _ = classify.fetch_batch_texts(docs, 100, store)
        public.assert_not_called()
        self.assertEqual(sorted(texts), ["gone", "priv"])

    def test_private_documents_without_a_store_are_refused(self):
        with (
            mock.patch.object(classify, "fetch_texts", return_value=({}, {})),
            self.assertRaisesRegex(ValueError, "TextStore"),
        ):
            classify.fetch_batch_texts(public_and_private_docs(), 10, None)


class ProcessBatchTests(unittest.TestCase):
    def run_batch(self, texts, errors):
        docs = [{"id": doc_id, "visibility": "public"} for doc_id in ["a", "b", "c"]]
        with (
            mock.patch.object(classify, "fetch_texts", return_value=(texts, errors)),
            mock.patch.object(classify, "classify_batch", side_effect=fake_classify),
        ):
            return classify.process_batch(
                docs, None, None, "legal", None, "finance", 512, 2000, None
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
    def run_local(self, texts, errors, docs=None, env=None):
        docs = docs or [{"id": doc_id, "visibility": "public"} for doc_id in ["a", "b", "c"]]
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
                mock.patch.dict(os.environ, env or {}),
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

    @mock.patch.object(common, "text_store")
    def test_a_failed_fetch_saves_the_other_labels_and_exits_1(self, _):
        code, saved, printed = self.run_local({"a": "A lease.", "c": "A memo."}, {"b": "HTTP 503"})
        self.assertEqual(code, 1)
        self.assertEqual(saved, ["a", "c"])
        self.assertIn("b: HTTP 503", printed)

    @mock.patch.object(common, "text_store")
    def test_a_run_without_failures_exits_0(self, _):
        code, saved, _ = self.run_local({"a": "A", "b": "B", "c": "C"}, {})
        self.assertEqual(code, 0)
        self.assertEqual(saved, ["a", "b", "c"])

    def test_public_documents_need_no_r2_credentials_with_a_text_base_url(self):
        with (
            mock.patch.object(common, "TEXT_BASE_URL", "http://localhost/extracted"),
            mock.patch.object(common, "text_store") as text_store,
        ):
            code, saved, _ = self.run_local({"a": "A", "b": "B", "c": "C"}, {})
        self.assertEqual((code, saved), (0, ["a", "b", "c"]))
        text_store.assert_not_called()

    def test_private_documents_are_labeled_from_the_store(self):
        store = FakePrivateStore({"priv": "Private text", "gone": "More"})
        with mock.patch.object(common, "text_store", return_value=store):
            code, saved, printed = self.run_local(
                {"pub": "Public text"}, {}, public_and_private_docs()
            )
        self.assertEqual(code, 0)
        self.assertEqual(sorted(saved), ["gone", "priv", "pub"])
        self.assertIn("2 of them private", printed)

    def test_documents_without_r2_credentials_exit_1_and_label_nothing(self):
        blank = {"CLOUDFLARE_ACCOUNT_ID": "", "R2_ENDPOINT": "", "R2_ACCESS_KEY_ID": ""}
        for docs in [public_and_private_docs(), public_and_private_docs()[:1]]:
            with (
                self.subTest(docs=docs),
                mock.patch.object(common, "TEXT_BASE_URL", ""),
                mock.patch.object(common, "text_store", common.TextStore.from_env),
            ):
                code, saved, printed = self.run_local({"pub": "Public text"}, {}, docs, blank)
                self.assertEqual(code, 1)
                self.assertEqual(saved, [])
                self.assertIn("R2_ACCESS_KEY_ID", printed)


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

    def test_has_no_default_so_text_is_read_from_the_bucket(self):
        self.assertEqual(self.base_url(""), "")

    def test_extracted_text_base_url_overrides_it(self):
        self.assertEqual(
            self.base_url("http://localhost:9000/docx-corpus/extracted/"),
            "http://localhost:9000/docx-corpus/extracted",
        )


class FakeModal(types.ModuleType):
    """A modal module whose functions run here when called with .remote or .map."""

    def __init__(self):
        super().__init__("modal")
        self.Image = self.Volume = self.Secret = mock.MagicMock()
        self.remote_calls: list[dict] = []

    def App(self, name):
        app = mock.MagicMock()
        app.function = lambda **_: self.wrap
        return app

    def wrap(self, function):
        def remote(**kwargs):
            self.remote_calls.append(kwargs)
            return function(**kwargs)

        return types.SimpleNamespace(remote=remote, map=lambda *args: map(function, *args))


class FakeInputs(dict):
    def to(self, device):
        return self


class FakeModel:
    config = types.SimpleNamespace(id2label={0: "legal"})

    def to(self, device):
        return self

    def eval(self):
        return self

    def __call__(self, texts):
        return types.SimpleNamespace(logits=torch.zeros(len(texts), 1))


class TextSourceTests(unittest.TestCase):
    """Without EXTRACTED_TEXT_BASE_URL, public text is read from the bucket."""

    PUBLIC = test_stored_text.PUBLISHED
    PRIVATE = test_stored_text.PRIVATE

    def setUp(self):
        self.enterContext(test_stored_text.fake_bucket())
        common.text_store.cache_clear()
        self.addCleanup(common.text_store.cache_clear)
        self.enterContext(mock.patch.object(common, "TEXT_BASE_URL", ""))
        self.urlopen = self.enterContext(mock.patch("urllib.request.urlopen"))
        self.out = self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def assert_read_from_the_bucket(self, *paths):
        self.urlopen.assert_not_called()
        requests = sorted(test_stored_text.FakeS3.requests)
        self.assertEqual(requests, [("GET", f"/corpus/{path}", True) for path in sorted(paths)])

    def test_label_and_train_read_public_text_from_the_bucket(self):
        texts = common.fetch_documents_text_parallel([self.PUBLIC], max_chars=6)
        self.assertEqual(texts, {self.PUBLIC: "Public"})
        self.assert_read_from_the_bucket(f"extracted/{self.PUBLIC}.txt")

    def test_local_classification_reads_all_text_from_the_bucket(self):
        docs = [
            {"id": self.PUBLIC, "visibility": "public"},
            {"id": self.PRIVATE, "visibility": "private"},
        ]
        texts, errors = classify.fetch_batch_texts(docs, 2000, common.text_store())
        self.assertEqual(texts, {self.PUBLIC: "Public text", self.PRIVATE: "Private text"})
        self.assertEqual(errors, {})
        self.assert_read_from_the_bucket(
            f"extracted/{self.PUBLIC}.txt", f"private/extracted/{self.PRIVATE}.txt"
        )

    def test_modal_classification_reads_all_text_from_the_bucket(self):
        connection = mock.MagicMock()
        cursor = connection.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = [
            (self.PUBLIC, "public", None),
            (self.PRIVATE, "private", None),
        ]
        args = argparse.Namespace(
            gpu="t4",
            languages=None,
            workers=1,
            dry_run=True,
            limit=None,
            min_words=10,
            max_length=512,
            max_chars=2000,
        )
        with (
            mock.patch.dict(sys.modules, {"modal": FakeModal()}),
            mock.patch.dict(os.environ, {"DATABASE_URL": "unused"}),
            mock.patch.object(psycopg2, "connect", return_value=connection),
            mock.patch(
                "transformers.AutoTokenizer.from_pretrained",
                return_value=lambda texts, **_: FakeInputs(texts=texts),
            ),
            mock.patch(
                "transformers.AutoModelForSequenceClassification.from_pretrained",
                return_value=FakeModel(),
            ),
        ):
            classify.run_modal(args)
        self.assertIn("Classified: 2, Errors: 0", self.out.getvalue())
        self.assert_read_from_the_bucket(
            f"extracted/{self.PUBLIC}.txt", f"private/extracted/{self.PRIVATE}.txt"
        )

    def test_modal_training_is_sent_text_read_from_the_bucket(self):
        class Sent(Exception):
            pass

        modal = FakeModal()
        modal.wrap = lambda function: types.SimpleNamespace(remote=mock.Mock(side_effect=send))

        def send(**kwargs):
            modal.remote_calls.append(kwargs)
            raise Sent

        with tempfile.TemporaryDirectory() as tmp:
            labeled = Path(tmp) / "labeled.jsonl"
            labeled.write_text(json.dumps({"id": self.PUBLIC, "document_type": "legal"}) + "\n")
            argv = ["train.py", "--input", str(labeled), "--modal"]
            with (
                mock.patch.dict(sys.modules, {"modal": modal}),
                mock.patch.object(sys, "argv", argv),
                self.assertRaises(Sent),
            ):
                train.main()
        self.assertEqual(modal.remote_calls[0]["texts"], {self.PUBLIC: "Public text"})
        self.assert_read_from_the_bucket(f"extracted/{self.PUBLIC}.txt")


LABELER = label_store.Labeler(
    "test-classify-model", "2.0.0", "first_2000_chars", {"max_chars": 2000}
)


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class PendingDocumentsTests(unittest.TestCase):
    IDS = {"7" * 64: "public", "8" * 64: "private"}

    def setUp(self):
        self.conn = psycopg2.connect(TEST_DATABASE_URL)
        self.conn.autocommit = True
        self.addCleanup(self.conn.close)
        self.addCleanup(self.clear_fixtures)
        with self.conn.cursor() as cur:
            for doc_id, visibility in self.IDS.items():
                cur.execute(
                    "INSERT INTO documents (id, source_url, crawl_id, status, served_sha256,"
                    " visibility, extracted_at, word_count, char_count)"
                    " VALUES (%s, %s, 'CC-MAIN-TEST', 'uploaded', %s, %s, NOW(), 50, 300)",
                    (doc_id, f"https://example.com/{doc_id}.docx", doc_id, visibility),
                )

    def clear_fixtures(self):
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM documents WHERE id IN %s", (tuple(self.IDS),))

    def test_private_documents_are_pending_with_their_visibility_and_recorded_text(self):
        private = "8" * 64
        with self.conn.cursor() as cur:
            cur.execute(
                "UPDATE documents SET extracted_text_sha256 = %s, extracted_json_sha256 = %s"
                " WHERE id = %s",
                ("1" * 64, "2" * 64, private),
            )
        with mock.patch.dict(os.environ, {"DATABASE_URL": TEST_DATABASE_URL or ""}):
            docs = classify.get_unclassified_documents()
        pending = {
            d["id"]: (d["visibility"], d["text_sha256"]) for d in docs if d["id"] in self.IDS
        }
        self.assertEqual(pending, {"7" * 64: ("public", None), private: ("private", "1" * 64)})


@unittest.skipUnless(TEST_DATABASE_URL, "TEST_DATABASE_URL is not set")
class SaveLabelsTests(unittest.TestCase):
    IDS = ("test-classify-labeled", "test-classify-untouched")
    COPY = "f" * 64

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
            cur.execute("DELETE FROM documents WHERE id IN %s", ((*self.IDS, self.COPY),))

    def tearDown(self):
        self.clear_fixtures()
        self.conn.close()

    def add_copy(self, document_type=None, served_by=IDS):
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO documents (id, source_url, crawl_id, status, document_type,"
                " served_sha256) VALUES (%s, 'https://example.org/c.docx', 'CC-MAIN-TEST',"
                " 'uploaded', %s, %s)",
                (self.COPY, document_type, self.COPY),
            )
            cur.execute(
                "UPDATE documents SET served_sha256 = %s WHERE id IN %s", (self.COPY, served_by)
            )

    def statuses(self) -> list[tuple]:
        return self.query(
            "SELECT id, status, canonical_id, error_message, document_type FROM documents"
            " WHERE id IN %s ORDER BY id",
            ((*self.IDS, self.COPY),),
        )

    def test_batch_locks_its_rows_and_the_clean_copy_they_serve_in_id_order(self):
        self.add_copy(served_by=(self.IDS[0],))
        with contextlib.closing(psycopg2.connect(TEST_DATABASE_URL)) as batch:
            with batch.cursor() as cur:
                cur.execute(label_store.LOCK_LABEL_ROWS, (list(reversed(self.IDS)),))
                self.assertEqual(cur.fetchall(), [(self.COPY,), (self.IDS[0],), (self.IDS[1],)])
                with self.conn.cursor() as other:
                    other.execute("SET lock_timeout = '50ms'")
                    with self.assertRaises(psycopg2.errors.LockNotAvailable):
                        other.execute(
                            "SELECT 1 FROM documents WHERE id = %s FOR NO KEY UPDATE",
                            (self.COPY,),
                        )
            batch.rollback()

    def test_the_lowest_raw_document_decides_for_a_shared_clean_copy(self):
        self.add_copy(document_type="forms")
        self.assertEqual(self.save([self.label(self.IDS[1])]), 1)
        self.assertEqual(self.statuses()[0], (self.COPY, "uploaded", None, None, "forms"))
        self.save([self.label(self.IDS[0])])
        self.assertEqual(self.statuses()[0], (self.COPY, "retired", self.IDS[0], None, "forms"))

    def test_keeps_the_only_classified_copy_listed(self):
        self.add_copy(document_type="forms", served_by=(self.IDS[0],))
        self.save([self.label(self.COPY)])
        self.assertEqual(self.statuses()[0], (self.COPY, "uploaded", None, None, "legal"))
        self.save([self.label(self.IDS[0])])
        self.assertEqual(self.statuses()[0][1:4], ("retired", self.IDS[0], None))

    def test_labeling_the_raw_document_retires_an_unclassified_copy(self):
        self.add_copy(served_by=(self.IDS[0],))
        self.save([self.label(self.IDS[0])])
        self.assertEqual(self.statuses()[0], (self.COPY, "retired", self.IDS[0], None, None))

    def test_a_private_raw_document_does_not_retire_its_public_copy(self):
        self.add_copy(served_by=(self.IDS[0],))
        with self.conn.cursor() as cur:
            cur.execute("UPDATE documents SET visibility = 'private' WHERE id = %s", (self.IDS[0],))
        self.save([self.label(self.IDS[0])])
        self.assertEqual(self.statuses()[0], (self.COPY, "uploaded", None, None, None))

    def test_the_lowest_public_raw_document_decides_for_a_shared_clean_copy(self):
        self.add_copy()
        with self.conn.cursor() as cur:
            cur.execute("UPDATE documents SET visibility = 'private' WHERE id = %s", (self.IDS[0],))
        self.save([self.label(self.IDS[1])])
        self.assertEqual(self.statuses()[0], (self.COPY, "retired", self.IDS[1], None, None))

    def test_an_unclassified_shared_copy_goes_even_while_the_kept_raw_is_unclassified(self):
        self.add_copy()
        self.save([self.label(self.IDS[1])])
        self.assertEqual(self.statuses()[0], (self.COPY, "retired", self.IDS[0], None, None))

    def test_a_copy_whose_raw_documents_are_not_listed_stays(self):
        self.add_copy(document_type="forms")
        with self.conn.cursor() as cur:
            cur.execute("UPDATE documents SET status = 'duplicate' WHERE id IN %s", (self.IDS,))
        self.save([self.label(doc_id) for doc_id in (self.COPY, *self.IDS)])
        self.assertEqual(self.statuses()[0][:2], (self.COPY, "uploaded"))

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
        self.add_copy(document_type="legal", served_by=(self.IDS[0],))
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
