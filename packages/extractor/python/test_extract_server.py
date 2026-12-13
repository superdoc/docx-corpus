"""
stdlib unittest tests for extract_server.py: what it answers for documents built in code,
recorded in expect/, and that extracted/{id}.json keeps the DoclingDocument shape.

Run from packages/extractor/python with:
  uv run --locked python -I test_extract_server.py

Set UPDATE_EXPECT=1 to rewrite the recordings, then read the diff before committing it.
"""

import difflib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "docxir" / "tests"))
import synthetic  # noqa: E402

EXPECT = HERE / "expect"
UPDATE = os.environ.get("UPDATE_EXPECT") == "1"
DOCUMENTS = [
    "merged_cells",
    "nested_table",
    "headings_lists",
    "sections_headers",
    "notes",
    "textbox",
    "math",
    "tracked_changes",
    "sdt_wrapped",
    "fields",
    "rtl",
]
DOCLING_KEYS = [
    "schema_name",
    "version",
    "name",
    "origin",
    "furniture",
    "body",
    "groups",
    "texts",
    "pictures",
    "tables",
    "key_value_items",
    "form_items",
    "pages",
]


TIME_LIMIT = "20"


def legacy_merges():
    """A vertical merge interrupted by a short row, then a cell merged with hMerge."""
    t = synthetic
    rows = [
        t.tr([t.tc("Topa"), t.tc("Topb", '<w:vMerge w:val="restart"/>')]),
        t.tr([t.tc("Shorta")], '<w:gridAfter w:val="1"/>'),
        t.tr([t.tc("Lowa"), t.tc(t.p(""), "<w:vMerge/>")]),
        t.tr([t.tc("Wide", '<w:hMerge w:val="restart"/>'), t.tc(t.p(""), "<w:hMerge/>")]),
    ]
    return t.write_docx(t.doc(t.tbl(rows, 2)))


def hmerge_only():
    """Two cells merged with the legacy hMerge alone, without gridSpan or vMerge."""
    t = synthetic
    rows = [
        t.tr([t.tc("Merged", '<w:hMerge w:val="restart"/>'), t.tc(t.p(""), "<w:hMerge/>")]),
        t.tr([t.tc("Lefta"), t.tc("Righta")]),
    ]
    return t.write_docx(t.doc(t.tbl(rows, 2)))


def lone_restart():
    """A vMerge restart that no cell below continues, so no cells are merged."""
    t = synthetic
    rows = [
        t.tr([t.tc("Alonea", '<w:vMerge w:val="restart"/>'), t.tc("Aloneb")]),
        t.tr([t.tc("Belowa"), t.tc("Belowb")]),
    ]
    return t.write_docx(t.doc(t.tbl(rows, 2)))


def cell_images():
    """A table with an image in a cell and another in a nested table, then an image outside it."""
    t = synthetic
    image = t.p(
        "",
        runs="<w:r><w:drawing><wp:inline><a:graphic><a:graphicData>"
        '<a:blip r:embed="rIdImage"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>',
    )
    nested = t.tbl([t.tr([t.tc("Innercell"), t.tc(image)])], 2)
    rows = [t.tr([t.tc(image + t.p("Logocell")), t.tc(nested + t.p(""))])]
    return t.write_docx(t.doc(t.tbl(rows, 2) + image + t.p("Aftertable")))


def textbox_images():
    """An image in a text box, anchored in the body and again in a table cell."""
    t = synthetic
    image = t.p(
        "",
        runs="<w:r><w:drawing><wp:inline><a:graphic><a:graphicData>"
        '<a:blip r:embed="rIdImage"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>',
    )
    box = t.p(
        "",
        runs=t.r("Anchor ")
        + '<w:r><w:pict><v:shape id="tb1" type="#_x0000_t202"><v:textbox><w:txbxContent>'
        + image
        + t.p("Boxcaption")
        + "</w:txbxContent></v:textbox></v:shape></w:pict></w:r>",
    )
    rows = [t.tr([t.tc(box), t.tc("Othercell")])]
    return t.write_docx(t.doc(box + t.tbl(rows, 2) + t.p("Aftertable")))


def section_altchunk():
    """An HTML altChunk between two paragraphs of the second section."""
    t = synthetic
    html = "<html><body><p>Chunktext</p></body></html>"
    body = (
        t.p("Firstsection", extra_ppr="<w:sectPr/>")
        + t.p("Secondbefore")
        + '<w:altChunk r:id="rIdAlt"/>'
        + t.p("Secondafter")
    )
    return t.write_docx(
        t.doc(body),
        {"word/chunk1.html": html},
        [("rIdAlt", "aFChunk", "chunk1.html", False)],
        defaults={"html": "text/html"},
    )


def protected_form():
    """A form-protected document whose docProps name its application."""
    t = synthetic
    settings = '<w:documentProtection w:edit="forms" w:enforcement="1"/>'
    return t.write_docx(
        t.doc(t.p("Protectedbody")),
        {
            "word/settings.xml": t.story("settings", settings),
            **t.doc_props(app={"Application": "Microsoft Office Word", "Pages": "1"}),
        },
        [("rIdS", "settings", "settings.xml", False)],
        {"/word/settings.xml": f"{t.CT_W}.settings+xml"},
    )


def edit_none():
    """Enforced protection that restricts nothing, a page count in non-ASCII digits and a
    template path that ends in a separator: not protected, no page count and no template."""
    t = synthetic
    settings = '<w:documentProtection w:edit="none" w:enforcement="1"/>'
    return t.write_docx(
        t.doc(t.p("Unrestrictedbody")),
        {
            "word/settings.xml": t.story("settings", settings),
            **t.doc_props(app={"Template": "Templates\\", "Pages": "\u00b2"}),
        },
        [("rIdS", "settings", "settings.xml", False)],
        {"/word/settings.xml": f"{t.CT_W}.settings+xml"},
    )


def empty():
    return synthetic.write_docx(synthetic.doc(""))


def run_server(paths, time_limit=TIME_LIMIT):
    proc = subprocess.run(
        [sys.executable, str(HERE / "extract_server.py"), time_limit],
        input="".join(f"{p}\n" for p in paths),
        capture_output=True,
        text=True,
        timeout=300,
        check=True,
    )
    lines = [json.loads(line) for line in proc.stdout.splitlines()]
    return lines[:2], lines[2:]


class ExtractServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        tmp = Path(cls.tmp.name)
        builds = {name: synthetic.CASES[name]["build"] for name in DOCUMENTS}
        builds["long_report"] = synthetic.long_report
        builds["legacy_merges"] = legacy_merges
        builds["hmerge_only"] = hmerge_only
        builds["lone_restart"] = lone_restart
        builds["cell_images"] = cell_images
        builds["textbox_images"] = textbox_images
        builds["section_altchunk"] = section_altchunk
        builds["protected_form"] = protected_form
        builds["edit_none"] = edit_none
        builds["empty"] = empty
        paths = []
        for name, build in builds.items():
            path = tmp / f"{name}.docx"
            path.write_bytes(build())
            paths.append(path)
        cls.long_report = tmp / "long_report.docx"
        not_zip = tmp / "not_a_zip.docx"
        not_zip.write_text("plain text")
        cls.documents = list(builds)
        cls.names = [*builds, "not_a_zip", "missing"]
        cls.signals, responses = run_server([*paths, not_zip, tmp / "missing.docx"])
        cls.responses = dict(zip(cls.names, responses, strict=True))
        cls.tmp_path = str(tmp)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_the_server_signals_ready_then_initialized(self):
        extractor = self.responses["empty"]["extractor"]
        self.assertEqual(
            self.signals, [{"ready": True}, {"initialized": True, "extractor": extractor}]
        )

    def test_extracted_json_keeps_the_docling_document_shape(self):
        for name in self.documents:
            with self.subTest(name):
                extraction = self.responses[name]["extraction"]
                self.assertEqual(list(extraction), DOCLING_KEYS)
                self.assertEqual(extraction["schema_name"], "DoclingDocument")
                self.assertEqual(extraction["name"], name)

    def test_responses_match_the_recordings(self):
        for name in self.names:
            with self.subTest(name):
                self.assert_recorded(name, self.responses[name])

    def test_a_document_still_compiling_at_the_time_limit_is_reported_as_timed_out(self):
        _, responses = run_server([self.long_report], time_limit="0")
        self.assert_recorded("time_limit", responses)

    def assert_recorded(self, name, response):
        text = json.dumps(response, ensure_ascii=False, indent=1)
        actual = text.replace(self.tmp_path, "<tmp>") + "\n"
        path = EXPECT / f"{name}.txt"
        if UPDATE:
            EXPECT.mkdir(exist_ok=True)
            path.write_text(actual, encoding="utf-8")
            return
        self.assertTrue(path.exists(), f"no recording for {name}; run with UPDATE_EXPECT=1")
        expected = path.read_text(encoding="utf-8")
        if actual != expected:
            diff = difflib.unified_diff(
                expected.splitlines(keepends=True),
                actual.splitlines(keepends=True),
                f"expect/{name}.txt",
                "actual",
            )
            self.fail("".join(diff))


if __name__ == "__main__":
    unittest.main()
