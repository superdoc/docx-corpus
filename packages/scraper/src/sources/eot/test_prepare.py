"""
stdlib unittest tests for prepare.py's pure parts. They need none of its dependencies.

Run with:
  python3 -I packages/scraper/src/sources/eot/test_prepare.py
"""

import contextlib
import importlib.util
import io
import json
import unittest
from datetime import datetime
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "prepare", Path(__file__).resolve().parent / "prepare.py"
)
assert spec and spec.loader
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)

DOCX = prepare.DOCX


def row(**overrides):
    base = {
        "url": "https://www.usaid.gov/a.docx",
        "fetch_time": datetime(2017, 1, 31, 19, 43, 40),
        "fetch_status": 200,
        "content_digest": "sha1:T3FLCHFXS7PE36ZQVVKZDJFDYO3XHZJV",
        "content_mime_type": "application/vnd.openxmlformats",
        "content_mime_detected": DOCX,
        "warc_filename": "crawl-data/EOT-2016/segments/IA-004/warc/a.warc.gz",
        "warc_record_offset": 86877836,
        "warc_record_length": 17673,
    }
    return {**base, **overrides}


class CandidateRuleTests(unittest.TestCase):
    def test_follows_common_crawls_rule(self):
        self.assertTrue(prepare.is_docx_capture(200, DOCX, None))
        self.assertTrue(prepare.is_docx_capture(200, "application/octet-stream", DOCX))
        self.assertTrue(prepare.is_docx_capture(200, "application/zip", prepare.TIKA_OOXML))
        self.assertTrue(prepare.is_docx_capture(200, None, prepare.TIKA_OOXML))
        self.assertFalse(prepare.is_docx_capture(404, DOCX, DOCX))
        self.assertFalse(prepare.is_docx_capture(None, DOCX, DOCX))
        self.assertFalse(prepare.is_docx_capture(200, "application/vnd.ms-excel", "x"))
        self.assertFalse(
            prepare.is_docx_capture(200, "application/vnd.ms-PowerPoint", prepare.TIKA_OOXML)
        )
        self.assertFalse(prepare.is_docx_capture(200, "text/html", "text/html"))


try:
    import pyarrow as pa
except ImportError:
    pa = None


@unittest.skipIf(pa is None, "needs pyarrow: uv run --with pyarrow python -I <this file>")
class CandidateMaskTests(unittest.TestCase):
    def test_keeps_a_match_in_either_column_when_the_other_is_missing(self):
        assert pa is not None
        rows = [
            (200, DOCX, None, True),
            (200, None, DOCX, True),
            (200, None, prepare.TIKA_OOXML, True),
            (200, "text/html", None, False),
            (None, DOCX, DOCX, False),
            (404, DOCX, None, False),
            (200, None, None, False),
        ]
        status, mime, detected, wanted = zip(*rows, strict=True)
        mask = prepare.candidate_mask(
            pa.array(status, pa.int16()),
            pa.array(mime, pa.string()),
            pa.array(detected, pa.string()),
        )
        self.assertEqual(mask.to_pylist(), list(wanted))


class RecordTests(unittest.TestCase):
    def test_writes_a_common_crawl_cdx_record(self):
        record = prepare.cdx_record(row())
        self.assertEqual(
            record,
            {
                "url": "https://www.usaid.gov/a.docx",
                "mime": "application/vnd.openxmlformats",
                "status": "200",
                "digest": "sha1:T3FLCHFXS7PE36ZQVVKZDJFDYO3XHZJV",
                "offset": "86877836",
                "length": "17673",
                "filename": "crawl-data/EOT-2016/segments/IA-004/warc/a.warc.gz",
                "timestamp": "20170131194340",
                "mime-detected": DOCX,
            },
        )
        self.assertEqual(json.loads(json.dumps(record)), record)

    def test_leaves_out_missing_optional_fields(self):
        record = prepare.cdx_record(row(fetch_time=None, content_mime_detected=None))
        assert record is not None
        self.assertNotIn("timestamp", record)
        self.assertNotIn("mime-detected", record)
        self.assertEqual(prepare.cdx_record(row(content_mime_type=None))["mime"], "")

    def test_drops_rows_it_cannot_fetch(self):
        for broken in (
            {"url": None},
            {"content_digest": None},
            {"warc_filename": None},
            {"warc_record_offset": None},
            {"warc_record_offset": -1},
            {"warc_record_length": 0},
        ):
            self.assertIsNone(prepare.cdx_record(row(**broken)), broken)


class ShardTests(unittest.TestCase):
    def test_puts_every_spelling_of_a_digest_in_one_shard(self):
        self.assertEqual(prepare.digest_key(" sha1:abc "), "ABC")
        self.assertEqual(prepare.digest_key("SHA1:ABC"), "ABC")
        self.assertEqual(prepare.digest_key("sha256:abc"), "sha256:abc")
        buckets = {prepare.bucket_of(d) for d in ("sha1:ABC", "abc", "SHA1:abc")}
        self.assertEqual(len(buckets), 1)
        self.assertNotEqual(prepare.bucket_of("sha1:ABC"), prepare.bucket_of("sha1:ABD"))

    def test_sizes_and_names_shards(self):
        self.assertEqual(prepare.shard_count(0, 5000), 1)
        self.assertEqual(prepare.shard_count(5000, 5000), 1)
        self.assertEqual(prepare.shard_count(5001, 5000), 2)
        self.assertEqual(prepare.shard_name(7), "shard-00007.jsonl")

    def test_refuses_to_upload_part_of_an_index(self):
        errors = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(errors):
            prepare.main(["EOT-2016", "--files", "1", "--upload"])
        self.assertIn("--upload needs the whole index", errors.getvalue())


if __name__ == "__main__":
    unittest.main()
