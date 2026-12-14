"""
stdlib unittest tests for docxir: every synthetic edge case passes its checks, the targets each
case produces match the recordings in tests/expect/, and hostile packages fail safely.

Run from packages/extractor/docxir with:
  uv run --locked python -I tests/test_docxir.py

Set UPDATE_EXPECT=1 to rewrite the recordings, then read the diff before committing it.
"""

import difflib
import io
import itertools
import json
import os
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from docxir import (
    DIGEST_VERSION,
    PackageError,
    compile_docx,
    faithful,
    markdown,
    package,
    view_digest,
)

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import synthetic  # noqa: E402

EXPECT = HERE / "expect"
UPDATE = os.environ.get("UPDATE_EXPECT") == "1"


def compile_bytes(data, **kwargs):
    return compile_docx(io.BytesIO(data), **kwargs)


def recording(name, case, ir):
    stats = json.dumps(ir["stats"], ensure_ascii=False, sort_keys=True, indent=1)
    return (
        f"case: {name}\n{case['desc']}\n\n"
        f"== faithful\n{faithful(ir)}\n"
        f"== markdown\n{markdown(ir)}\n"
        f"== {DIGEST_VERSION}\n{view_digest(ir)}\n\n"
        f"== stats\n{stats}\n"
    )


def assert_matches_recording(test, name, actual):
    path = EXPECT / f"{name}.txt"
    if UPDATE:
        EXPECT.mkdir(exist_ok=True)
        path.write_text(actual, encoding="utf-8")
        return
    test.assertTrue(path.exists(), f"no recording for {name}; run with UPDATE_EXPECT=1")
    expected = path.read_text(encoding="utf-8")
    if actual != expected:
        diff = difflib.unified_diff(
            expected.splitlines(keepends=True),
            actual.splitlines(keepends=True),
            f"expect/{name}.txt",
            "actual",
        )
        test.fail("".join(diff))


EXTRA_RECORDINGS = {"long_report"}


class SyntheticCaseTests(unittest.TestCase):
    def test_every_case_passes_its_checks_in_markdown(self):
        for name, case in synthetic.CASES.items():
            with self.subTest(name):
                md = markdown(compile_bytes(case["build"]()))
                ok, results = synthetic.evaluate(case, md)
                self.assertTrue(ok, f"{results}\n{md}")

    def test_text_cases_pass_their_checks_in_faithful_text(self):
        for name, case in synthetic.CASES.items():
            if case["kind"] != "text":
                continue
            with self.subTest(name):
                text = faithful(compile_bytes(case["build"]()))
                ok, results = synthetic.evaluate(case, text)
                self.assertTrue(ok, f"{results}\n{text}")

    def test_targets_match_the_recordings(self):
        for name, case in synthetic.CASES.items():
            with self.subTest(name):
                actual = recording(name, case, compile_bytes(case["build"]()))
                assert_matches_recording(self, name, actual)

    def test_a_hidden_run_counts_no_picture_on_its_paragraph(self):
        ir = compile_bytes(synthetic.CASES["hidden_textbox"]["build"]())
        self.assertEqual([b for b in ir["body"] if b.get("img")], [])

    def test_a_backslash_package_without_package_relationships_finds_its_main_part(self):
        body = synthetic.doc(synthetic.p("Clausetext", "ClauseHead"))
        for main_override in (True, False):
            with self.subTest(main_override=main_override):
                docx = synthetic.write_docx(body, main_override=main_override)
                data = synthetic.backslashed(docx, drop=("_rels/.rels",))
                pkg = package.Package(io.BytesIO(data))
                self.assertEqual(pkg.main_part(), "word/document.xml")
                pkg.close()
                self.assertIn("### Clausetext", markdown(compile_bytes(data)))

    def test_a_forward_slash_entry_wins_over_a_backslash_entry_with_the_same_name(self):
        forward = synthetic.doc(synthetic.p("Forwardtext"))
        backslash = synthetic.doc(synthetic.p("Backslashtext"))
        docx = synthetic.write_docx(forward)
        for backslash_first in (True, False):
            with self.subTest(backslash_first=backslash_first):
                buf = io.BytesIO()
                with zipfile.ZipFile(io.BytesIO(docx)) as src, zipfile.ZipFile(buf, "w") as dst:
                    if backslash_first:
                        dst.writestr("word\\document.xml", backslash)
                    for info in src.infolist():
                        dst.writestr(info.filename, src.read(info.filename))
                    if not backslash_first:
                        dst.writestr("word\\document.xml", backslash)
                text = faithful(compile_bytes(buf.getvalue()))
                self.assertIn("Forwardtext", text)
                self.assertNotIn("Backslashtext", text)

    def test_no_recording_is_left_without_a_case(self):
        recorded = {p.stem for p in EXPECT.glob("*.txt")}
        self.assertEqual(recorded - set(synthetic.CASES) - EXTRA_RECORDINGS, set())


class CatalogRecordTests(unittest.TestCase):
    def test_a_long_document_uses_every_section_of_the_record(self):
        ir = compile_bytes(synthetic.long_report())
        digest = view_digest(ir)
        actual = f"== {DIGEST_VERSION}\n{digest}\n"
        assert_matches_recording(self, "long_report", actual)

    def test_the_record_never_exceeds_its_limit(self):
        builds = {name: case["build"] for name, case in synthetic.CASES.items()}
        builds["long_report"] = synthetic.long_report
        builds["empty"] = lambda: synthetic.write_docx(synthetic.doc(""))
        limits = [*range(0, 40), *range(40, 2001, 40)]
        for name, build in builds.items():
            ir = compile_bytes(build())
            for limit in limits:
                with self.subTest(name=name, limit=limit):
                    self.assertLessEqual(len(view_digest(ir, limit)), limit)

    def test_a_page_count_that_is_not_a_number_is_left_out(self):
        body = synthetic.doc(synthetic.p("Bodytext"))
        for pages, shown in (("3", True), ("²", False)):
            with self.subTest(pages):
                props = synthetic.doc_props(app={"Pages": pages})
                ir = compile_bytes(synthetic.write_docx(body, props))
                self.assertEqual(f"{pages} pages" in view_digest(ir), shown)

    def test_moved_text_alone_counts_as_tracked_changes(self):
        a = 'w:author="Tester" w:date="2024-01-01T00:00:00Z"'
        move_from = f'<w:moveFrom w:id="1" {a}>' + synthetic.r("Movedword") + "</w:moveFrom>"
        move_to = f'<w:moveTo w:id="2" {a}>' + synthetic.r("Movedword") + "</w:moveTo>"
        body = synthetic.p("", runs=move_from + synthetic.r(" stays")) + synthetic.p(
            "", runs=synthetic.r("Destination ") + move_to
        )
        ir = compile_bytes(synthetic.write_docx(synthetic.doc(body)))
        self.assertIn("tracked changes", view_digest(ir))


def zip_bytes(entries, compression=zipfile.ZIP_DEFLATED):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression) as z:
        for name, data in entries.items():
            z.writestr(name, data)
    return buf.getvalue()


def with_part(docx, name, data):
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(docx)) as src, zipfile.ZipFile(buf, "w") as dst:
        for info in src.infolist():
            content = data if info.filename == name else src.read(info.filename)
            dst.writestr(info.filename, content, zipfile.ZIP_DEFLATED)
    return buf.getvalue()


def body_document(body, doctype=""):
    return (
        f'<?xml version="1.0" encoding="UTF-8"?>\n{doctype}'
        f"<w:document {synthetic.NS}><w:body>{body}<w:sectPr/></w:body></w:document>"
    )


class SafetyTests(unittest.TestCase):
    def test_a_file_that_is_not_a_zip_is_a_package_error(self):
        with self.assertRaisesRegex(PackageError, "not a zip"):
            compile_bytes(b"plain text, not a package")

    def test_a_corrupt_lzma_part_is_a_package_error(self):
        name = "word/document.xml"
        source = synthetic.write_docx(synthetic.doc(synthetic.p("Body")))
        buf = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(source)) as src, zipfile.ZipFile(buf, "w") as dst:
            for info in src.infolist():
                method = zipfile.ZIP_LZMA if info.filename == name else zipfile.ZIP_DEFLATED
                dst.writestr(info.filename, src.read(info.filename), method)
        docx = bytearray(buf.getvalue())
        with zipfile.ZipFile(io.BytesIO(bytes(docx))) as z:
            info = z.getinfo(name)
        data_start = info.header_offset + 30 + len(name) + len(info.extra)
        docx[data_start + 9 : data_start + info.compress_size] = b"\xff" * (info.compress_size - 9)
        with self.assertRaisesRegex(PackageError, "cannot inflate"):
            compile_bytes(bytes(docx))

    def test_a_highly_compressed_large_part_is_refused(self):
        docx = with_part(
            synthetic.write_docx(synthetic.doc(synthetic.p("Body"))),
            "word/document.xml",
            body_document(synthetic.p("Body")) + " " * (20 * 1024 * 1024),
        )
        with self.assertRaisesRegex(PackageError, "compression ratio too high"):
            compile_bytes(docx)

    def test_reading_more_than_the_inflate_budget_is_refused(self):
        docx = synthetic.write_docx(synthetic.doc(synthetic.p("Body")))
        with mock.patch.object(package, "MAX_INFLATED_BYTES", 1000):
            with self.assertRaisesRegex(PackageError, "inflates to more than the limit"):
                compile_bytes(docx)

    def test_a_part_larger_than_the_part_limit_is_refused(self):
        docx = synthetic.write_docx(synthetic.doc(synthetic.p("Body")))
        with mock.patch.object(package, "MAX_PART_BYTES", 200):
            with self.assertRaisesRegex(PackageError, "part too large"):
                compile_bytes(docx)

    def test_a_file_larger_than_the_file_limit_is_refused(self):
        docx = synthetic.write_docx(synthetic.doc(synthetic.p("Body")))
        with mock.patch.object(package, "MAX_FILE_BYTES", len(docx) - 1):
            with self.assertRaisesRegex(PackageError, "file too large"):
                compile_bytes(docx)

    def test_a_package_with_too_many_entries_is_refused(self):
        docx = zip_bytes({f"junk/{i}.xml": "" for i in range(11)})
        with mock.patch.object(package, "MAX_ENTRIES", 10):
            with self.assertRaisesRegex(PackageError, "too many zip entries"):
                compile_bytes(docx)

    def test_external_entities_are_not_resolved(self):
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as secret:
            secret.write("Secretfilecontent")
        try:
            uri = Path(secret.name).as_uri()
            doctype = f'<!DOCTYPE w:document [<!ENTITY xxe SYSTEM "{uri}">]>'
            docx = with_part(
                synthetic.write_docx(synthetic.doc(synthetic.p("Body"))),
                "word/document.xml",
                body_document(synthetic.p("Visible &xxe; end"), doctype),
            )
            text = faithful(compile_bytes(docx))
        finally:
            os.unlink(secret.name)
        self.assertNotIn("Secretfilecontent", text)
        self.assertIn("Visible", text)

    def test_nested_internal_entities_do_not_expand(self):
        entities = '<!ENTITY a "aaaaaaaaaa">' + "".join(
            f'<!ENTITY {chr(98 + i)} "{("&" + chr(97 + i) + ";") * 10}">' for i in range(8)
        )
        docx = with_part(
            synthetic.write_docx(synthetic.doc(synthetic.p("Body"))),
            "word/document.xml",
            body_document(synthetic.p("Laugh &i; end"), f"<!DOCTYPE w:document [{entities}]>"),
        )
        started = time.monotonic()
        text = faithful(compile_bytes(docx))
        self.assertLess(time.monotonic() - started, 5)
        self.assertLess(len(text), 1000)

    def test_going_over_the_inflate_budget_after_the_main_part_is_refused(self):
        notes = synthetic.story("footnotes", synthetic.p("Footnotetext" * 4000))
        docx = synthetic.write_docx(
            synthetic.doc(synthetic.p("Body")),
            {"word/footnotes.xml": notes},
            [("rIdFn", "footnotes", "footnotes.xml", False)],
        )
        with mock.patch.object(package, "MAX_INFLATED_BYTES", 30_000):
            with self.assertRaisesRegex(PackageError, "inflates to more than the limit"):
                compile_bytes(docx)

    def test_nested_altchunk_packages_count_against_the_inflate_budget(self):
        chunk = synthetic.write_docx(synthetic.doc(synthetic.p("Chunktext" * 3000)))
        docx = synthetic.write_docx(
            synthetic.doc('<w:altChunk r:id="rIdAlt"/>' * 3),
            {"word/chunk.docx": chunk},
            [("rIdAlt", "aFChunk", "chunk.docx", False)],
        )
        self.assertIn("Chunktext", faithful(compile_bytes(docx)))
        with mock.patch.object(package, "MAX_INFLATED_BYTES", 60_000):
            with self.assertRaisesRegex(PackageError, "inflates to more than the limit"):
                compile_bytes(docx)

    def test_the_time_limit_applies_inside_one_paragraph(self):
        runs = "".join(synthetic.r(f"Word{i}") for i in range(200))
        docx = synthetic.write_docx(synthetic.doc(synthetic.p("", runs=runs)))
        clock = itertools.count()
        with mock.patch.object(package.time, "monotonic", lambda: next(clock)):
            with self.assertRaisesRegex(PackageError, "took longer than"):
                compile_bytes(docx, time_limit=100)

    def test_the_time_limit_applies_inside_a_nested_altchunk(self):
        chunk = synthetic.write_docx(synthetic.doc(synthetic.p("Chunktext") * 300))
        document = (
            f'<?xml version="1.0" encoding="UTF-8"?>\n<w:document {synthetic.NS}><w:body>'
            '<w:p><w:r><w:t>Body</w:t></w:r></w:p><w:altChunk r:id="rIdAlt"/></w:body></w:document>'
        )
        docx = synthetic.write_docx(
            document, {"word/chunk.docx": chunk}, [("rIdAlt", "aFChunk", "chunk.docx", False)]
        )
        clock = itertools.count()
        with mock.patch.object(package.time, "monotonic", lambda: next(clock)):
            with self.assertRaisesRegex(PackageError, "took longer than"):
                compile_bytes(docx, time_limit=100)

    def test_deeply_nested_markup_is_a_package_error(self):
        depth = 5000
        runs = "<w:customXml>" * depth + synthetic.r("Deep") + "</w:customXml>" * depth
        docx = synthetic.write_docx(synthetic.doc(synthetic.p("", runs=runs)))
        with self.assertRaisesRegex(PackageError, "nested too deeply"):
            compile_bytes(docx)

    def test_a_huge_lettered_list_number_keeps_its_labels_short(self):
        numbering = synthetic.story(
            "numbering",
            '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="2000000000"/>'
            '<w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>'
            '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>',
        )
        num_pr = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'
        items = "".join(synthetic.p(f"Item{i}", extra_ppr=num_pr) for i in range(3))
        docx = synthetic.write_docx(synthetic.doc(items), {"word/numbering.xml": numbering})
        text = faithful(compile_bytes(docx))
        self.assertIn("Item2", text)
        self.assertLess(len(text), 1000)

    def test_malformed_numbers_in_numbering_symbols_and_columns_are_ignored(self):
        numbering = synthetic.story(
            "numbering",
            '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="x"><w:start w:val="1²"/>'
            '<w:lvlRestart w:val="²"/><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>'
            '<w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="y"/></w:num>',
        )
        num_pr = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'
        body = synthetic.p("Listitem", extra_ppr=num_pr) + synthetic.p(
            "", runs='<w:r><w:sym w:font="Symbol" w:char="-1"/></w:r>' + synthetic.r("Symbolline")
        )
        docx = synthetic.write_docx(
            synthetic.doc(body, sect='<w:sectPr><w:cols w:num="²"/></w:sectPr>'),
            {"word/numbering.xml": numbering},
        )
        text = faithful(compile_bytes(docx))
        self.assertIn("Listitem", text)
        self.assertIn("Symbolline", text)

    def test_an_rtf_altchunk_keeps_characters_outside_the_basic_plane(self):
        rtf = r"{\rtf1\ansi Rtfbefore \u55357?\u56832? Rtfafter\par}"
        docx = synthetic.write_docx(
            synthetic.doc('<w:altChunk r:id="rIdAlt"/>'),
            {"word/chunk.rtf": rtf},
            [("rIdAlt", "aFChunk", "chunk.rtf", False)],
        )
        text = faithful(compile_bytes(docx))
        self.assertIn("Rtfbefore \U0001f600 Rtfafter", text)
        text.encode("utf-8")

    def test_many_block_content_controls_compile_well_within_the_time_limit(self):
        control = "<w:sdt><w:sdtContent>" + synthetic.p("Item") + "</w:sdtContent></w:sdt>"
        docx = synthetic.write_docx(synthetic.doc(control * 30_000))
        self.assertEqual(len(compile_bytes(docx, time_limit=10)["body"]), 30_000)

    def test_a_document_over_its_time_limit_is_a_package_error(self):
        docx = synthetic.write_docx(synthetic.doc(synthetic.p("Body") * 50))
        with self.assertRaisesRegex(PackageError, "took longer than"):
            compile_bytes(docx, time_limit=-1)

    def test_a_document_within_its_time_limit_compiles(self):
        docx = synthetic.write_docx(synthetic.doc(synthetic.p("Body")))
        self.assertEqual(faithful(compile_bytes(docx, time_limit=30)), "Body\n")


if __name__ == "__main__":
    unittest.main()
