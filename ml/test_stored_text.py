"""
stdlib unittest tests for stored_text.py, against a local stand-in for the S3
API that records every request. Nothing reaches R2.

Run with:
  uv run --project ml --locked python -I ml/test_stored_text.py
"""

import contextlib
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import stored_text  # noqa: E402

PRIVATE = "b" * 64
DENIED = "c" * 64
GONE = "d" * 64
EMPTY = "e" * 64
PUBLISHED = "a" * 64
RECORDED = "1" * 64

OBJECTS = {
    f"/corpus/private/extracted/{PRIVATE}/{RECORDED}.txt": b"Recorded text",
    f"/corpus/private/extracted/{PRIVATE}.txt": b"Private text",
    f"/corpus/private/extracted/{EMPTY}.txt": b"",
    f"/corpus/extracted/{GONE}.txt": b"Public text",
    f"/corpus/extracted/{PUBLISHED}.txt": b"Public text",
}
DENIED_PATHS = {f"/corpus/private/extracted/{DENIED}.txt"}


class FakeS3(BaseHTTPRequestHandler):
    requests: list[tuple[str, str, bool]] = []

    def record(self):
        signed = "AWS4-HMAC-SHA256" in self.headers.get("Authorization", "")
        FakeS3.requests.append((self.command, self.path, signed))

    def reply(self, status, body, content_type="application/xml"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.record()
        if self.path in DENIED_PATHS:
            self.reply(403, b"<Error><Code>AccessDenied</Code><Message>no</Message></Error>")
        elif self.path in OBJECTS:
            self.reply(200, OBJECTS[self.path], "text/plain")
        else:
            self.reply(404, b"<Error><Code>NoSuchKey</Code><Message>gone</Message></Error>")

    def refuse(self):
        self.record()
        self.reply(405, b"<Error><Code>MethodNotAllowed</Code></Error>")

    do_PUT = do_POST = do_DELETE = do_HEAD = refuse

    def log_message(self, format, *args):
        pass


@contextlib.contextmanager
def fake_bucket():
    """The R2 environment variables pointed at a fresh FakeS3."""
    FakeS3.requests = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeS3)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = {
        "R2_ENDPOINT": f"http://127.0.0.1:{server.server_address[1]}",
        "R2_ACCESS_KEY_ID": "test-key",
        "R2_SECRET_ACCESS_KEY": "test-secret",
        "R2_BUCKET_NAME": "corpus",
    }
    try:
        with mock.patch.dict(os.environ, env):
            yield
    finally:
        server.shutdown()
        server.server_close()


class TextStoreTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(fake_bucket())
        self.store = stored_text.TextStore.from_env(max_connections=4)

    def paths(self):
        return [path for _, path, _ in FakeS3.requests]

    def test_reads_the_text_the_database_recorded(self):
        self.assertEqual(self.store.read_text(PRIVATE, "private", RECORDED, 8), "Recorded")
        self.assertEqual(self.paths(), [f"/corpus/private/extracted/{PRIVATE}/{RECORDED}.txt"])

    def test_reads_the_text_of_a_document_extracted_before_its_hash_was_recorded(self):
        self.assertEqual(self.store.read_text(PRIVATE, "private", None, 7), "Private")
        self.assertEqual(self.paths(), [f"/corpus/private/extracted/{PRIVATE}.txt"])

    def test_reads_a_public_documents_text_from_its_public_key(self):
        self.assertEqual(self.store.read_text(PUBLISHED, "public", RECORDED, 6), "Public")
        self.assertEqual(FakeS3.requests, [("GET", f"/corpus/extracted/{PUBLISHED}.txt", True)])

    def test_never_reads_a_private_documents_public_key_even_when_it_has_text(self):
        with self.assertRaises(stored_text.TextNotFound) as missing:
            self.store.read_text(GONE, "private", None, 2000)
        self.assertEqual(str(missing.exception), f"no text at private/extracted/{GONE}.txt")
        self.assertEqual(self.paths(), [f"/corpus/private/extracted/{GONE}.txt"])

    def test_a_failure_other_than_a_missing_key_is_raised_as_it_is(self):
        with self.assertRaisesRegex(Exception, "AccessDenied"):
            self.store.read_text(DENIED, "private", None, 2000)

    def test_fetch_texts_reports_each_failure_and_empty_text(self):
        docs = [
            (PRIVATE, "private", RECORDED),
            (GONE, "private", RECORDED),
            (EMPTY, "private", None),
            (DENIED, "private", None),
        ]
        texts, errors = self.store.fetch_texts(docs, 8)
        self.assertEqual(texts, {PRIVATE: "Recorded"})
        self.assertEqual(sorted(errors), sorted([GONE, EMPTY, DENIED]))
        self.assertIn("TextNotFound", errors[GONE])
        self.assertEqual(errors[EMPTY], "extracted text is empty")
        self.assertIn("AccessDenied", errors[DENIED])

    def test_every_request_for_a_private_document_is_a_signed_get_under_private(self):
        ids = [PRIVATE, GONE, EMPTY, DENIED, PUBLISHED]
        self.store.fetch_texts([(d, "private", None) for d in ids])
        self.assertEqual(len(FakeS3.requests), 5)
        for method, path, signed in FakeS3.requests:
            self.assertEqual((method, signed), ("GET", True))
            self.assertTrue(path.startswith("/corpus/private/extracted/"), path)


class FetchByVisibilityTests(unittest.TestCase):
    class Store(stored_text.TextStore):
        def __init__(self):
            super().__init__(None, "corpus")
            self.asked = []

        def fetch_texts(self, docs, max_chars=2000, max_workers=20):
            self.asked.extend(docs)
            return {d: "private" for d, _, _ in docs}, {}

    def test_private_ids_go_only_to_the_store_and_the_rest_only_to_the_public_fetch(self):
        asked_public = []

        def fetch_public(ids, max_chars):
            asked_public.extend(ids)
            return {d: "public" for d in ids}, {}

        store = self.Store()
        docs = [
            ("p1", "public", RECORDED),
            ("s1", "private", RECORDED),
            ("p2", "public", None),
            ("s2", "private", None),
        ]
        texts, errors = stored_text.fetch_by_visibility(docs, 10, fetch_public, store)
        self.assertEqual(asked_public, ["p1", "p2"])
        self.assertEqual(store.asked, [("s1", "private", RECORDED), ("s2", "private", None)])
        self.assertEqual(texts, {"p1": "public", "p2": "public", "s1": "private", "s2": "private"})
        self.assertEqual(errors, {})

    def test_private_ids_without_a_store_are_refused_not_dropped(self):
        with self.assertRaisesRegex(ValueError, "TextStore"):
            stored_text.fetch_by_visibility(
                [("s1", "private", None)], 10, lambda ids, mc: ({}, {}), None
            )


class KeyTests(unittest.TestCase):
    def test_the_key_matches_kept_extraction_keys_for_a_recorded_text(self):
        self.assertEqual(
            stored_text.text_key(PRIVATE, "private", RECORDED),
            f"private/extracted/{PRIVATE}/{RECORDED}.txt",
        )

    def test_the_key_matches_document_keys_for_a_text_with_no_recorded_hash(self):
        self.assertEqual(
            stored_text.text_key(PRIVATE, "private", None), f"private/extracted/{PRIVATE}.txt"
        )


class FromEnvTests(unittest.TestCase):
    def store(self, env):
        names = ["CLOUDFLARE_ACCOUNT_ID", "R2_ENDPOINT", "R2_BUCKET_NAME"]
        names += ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]
        clean = {k: v for k, v in os.environ.items() if k not in names}
        with mock.patch.dict(os.environ, {**clean, **env}, clear=True):
            return stored_text.TextStore.from_env()

    def test_uses_the_accounts_r2_endpoint_and_the_default_bucket(self):
        store = self.store(
            {"CLOUDFLARE_ACCOUNT_ID": "acct", "R2_ACCESS_KEY_ID": "k", "R2_SECRET_ACCESS_KEY": "s"}
        )
        self.assertEqual(store.client.meta.endpoint_url, "https://acct.r2.cloudflarestorage.com")
        self.assertEqual(store.bucket, "docx-corpus")

    def test_missing_credentials_are_named_without_their_values(self):
        with self.assertRaises(ValueError) as refused:
            self.store({"CLOUDFLARE_ACCOUNT_ID": "acct", "R2_SECRET_ACCESS_KEY": "PLACEHOLDER"})
        self.assertIn("R2_ACCESS_KEY_ID", str(refused.exception))
        self.assertNotIn("R2_SECRET_ACCESS_KEY", str(refused.exception))
        self.assertNotIn("PLACEHOLDER", str(refused.exception))

    def test_an_endpoint_is_required(self):
        with self.assertRaisesRegex(ValueError, "CLOUDFLARE_ACCOUNT_ID or R2_ENDPOINT"):
            self.store({"R2_ACCESS_KEY_ID": "k", "R2_SECRET_ACCESS_KEY": "s"})


if __name__ == "__main__":
    unittest.main()
