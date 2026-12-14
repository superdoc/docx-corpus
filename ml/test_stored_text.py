"""
stdlib unittest tests for stored_text.py, against a local stand-in for the S3
API that records every request. Nothing reaches R2.

Run with:
  uv run --project ml --locked python -I ml/test_stored_text.py
"""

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

PUBLIC = "a" * 64
PRIVATE = "b" * 64
DENIED = "c" * 64
GONE = "d" * 64
EMPTY = "e" * 64
LEGACY = "legacy-id"

OBJECTS = {
    f"/corpus/extracted/{PUBLIC}.txt": b"Public text",
    f"/corpus/private/extracted/{PUBLIC}.txt": b"Stale private copy",
    f"/corpus/private/extracted/{PRIVATE}.txt": b"Private text",
    f"/corpus/private/extracted/{DENIED}.txt": b"Private text",
    f"/corpus/extracted/{EMPTY}.txt": b"",
    f"/corpus/private/extracted/{LEGACY}.txt": b"Never read",
}
DENIED_PATHS = {f"/corpus/extracted/{DENIED}.txt"}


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


class TextStoreTests(unittest.TestCase):
    def setUp(self):
        FakeS3.requests = []
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeS3)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        env = {
            "R2_ENDPOINT": f"http://127.0.0.1:{self.server.server_address[1]}",
            "R2_ACCESS_KEY_ID": "test-key",
            "R2_SECRET_ACCESS_KEY": "test-secret",
            "R2_BUCKET_NAME": "corpus",
        }
        with mock.patch.dict(os.environ, env):
            self.store = stored_text.TextStore.from_env(max_connections=4)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def paths(self):
        return [path for _, path, _ in FakeS3.requests]

    def test_published_text_is_read_from_extracted(self):
        self.assertEqual(self.store.read_text(PUBLIC, 6), "Public")
        self.assertEqual(self.paths(), [f"/corpus/extracted/{PUBLIC}.txt"])

    def test_privately_kept_text_is_read_from_private_extracted(self):
        self.assertEqual(self.store.read_text(PRIVATE, 2000), "Private text")
        self.assertEqual(
            self.paths(),
            [f"/corpus/extracted/{PRIVATE}.txt", f"/corpus/private/extracted/{PRIVATE}.txt"],
        )

    def test_an_id_that_is_not_a_sha256_is_never_looked_up_privately(self):
        with self.assertRaisesRegex(stored_text.TextNotFound, f"no text at extracted/{LEGACY}"):
            self.store.read_text(LEGACY, 2000)
        self.assertEqual(self.paths(), [f"/corpus/extracted/{LEGACY}.txt"])

    def test_text_missing_from_both_keys_names_both(self):
        with self.assertRaises(stored_text.TextNotFound) as missing:
            self.store.read_text(GONE, 2000)
        self.assertEqual(
            str(missing.exception),
            f"no text at extracted/{GONE}.txt or private/extracted/{GONE}.txt",
        )

    def test_a_failure_other_than_a_missing_key_is_not_retried_privately(self):
        with self.assertRaisesRegex(Exception, "AccessDenied"):
            self.store.read_text(DENIED, 2000)
        self.assertNotIn(f"/corpus/private/extracted/{DENIED}.txt", self.paths())

    def test_fetch_texts_reports_each_failure_and_empty_text(self):
        texts, errors = self.store.fetch_texts([PUBLIC, PRIVATE, GONE, EMPTY, DENIED], 7)
        self.assertEqual(texts, {PUBLIC: "Public ", PRIVATE: "Private"})
        self.assertEqual(sorted(errors), sorted([GONE, EMPTY, DENIED]))
        self.assertIn("TextNotFound", errors[GONE])
        self.assertEqual(errors[EMPTY], "extracted text is empty")
        self.assertIn("AccessDenied", errors[DENIED])

    def test_every_request_is_a_signed_get(self):
        self.store.fetch_texts([PUBLIC, PRIVATE, GONE, EMPTY, DENIED, LEGACY])
        self.assertTrue(FakeS3.requests)
        self.assertEqual(
            {(method, signed) for method, _, signed in FakeS3.requests}, {("GET", True)}
        )


class KeyTests(unittest.TestCase):
    def test_private_keys_need_a_sha256_id(self):
        for doc_id in [LEGACY, "A" * 64, "a" * 63, f"../{'a' * 64}", ""]:
            with self.subTest(doc_id=doc_id), self.assertRaises(ValueError):
                stored_text.private_extracted_text_key(doc_id)

    def test_keys_match_the_storage_layout(self):
        self.assertEqual(
            stored_text.text_keys(PUBLIC),
            [f"extracted/{PUBLIC}.txt", f"private/extracted/{PUBLIC}.txt"],
        )
        self.assertEqual(stored_text.text_keys(LEGACY), [f"extracted/{LEGACY}.txt"])


class FromEnvTests(unittest.TestCase):
    def store(self, env):
        names = ["CLOUDFLARE_ACCOUNT_ID", "R2_ENDPOINT", "R2_BUCKET_NAME"]
        names += ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]
        clean = {k: v for k, v in os.environ.items() if k not in names}
        with mock.patch.dict(os.environ, {**clean, **env}, clear=True):
            return stored_text.TextStore.from_env()

    def test_uses_the_accounts_r2_endpoint_and_the_default_bucket(self):
        store = self.store(
            {
                "CLOUDFLARE_ACCOUNT_ID": "acct",
                "R2_ACCESS_KEY_ID": "k",
                "R2_SECRET_ACCESS_KEY": "s",
            }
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
