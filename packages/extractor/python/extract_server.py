#!/usr/bin/env python3
"""Persistent DOCX extraction server using docxir.

Takes the time limit for each document, in seconds, and the path of the Unix socket to serve
on. Loads every language model up front, then serves workers through fork_server, which all
share the models. A worker reads file paths, one per line, and writes one JSON line per
document: the faithful text, its word and character counts, the table and image counts, the
detected language, the document as a DoclingDocument, its facets, page and section counts and
document properties, and the extractor's name and version, which the initialized signal and
each worker's hello also carry. A document that fails after its time limit has passed is
reported as timed out, in the same words as the worker's own timeout.
"""

import hashlib
import json
import re
import sys
import time
from importlib.metadata import version
from pathlib import Path
from typing import Any

from docling_json import docling_document
from docxir import PackageError, compile_docx, faithful
from fork_server import serve
from lingua import LanguageDetectorBuilder

EXTRACTOR = f"docxir/{version('docxir')}"
LANGUAGE_SAMPLE_CHARS = 2000
LANGUAGE_MIN_CHARS = 50
TRACKED_CHANGES = (
    "ins",
    "del",
    "move_to",
    "move_from",
    "del_blocks",
    "del_para_marks",
    "ins_para_marks",
    "del_rows",
)
DOC_PROPS = ("title", "application", "template", "attached_template")
MERGE_CONTINUATIONS = ("continue", "hcontinue")
PAGE_COUNT = re.compile(r"[0-9]{1,6}")


class LanguageDetector:
    def __init__(self):
        self.detector = (
            LanguageDetectorBuilder.from_all_languages().with_preloaded_language_models().build()
        )

    def detect(self, text: str) -> tuple[str, float]:
        if not text or len(text) < LANGUAGE_MIN_CHARS:
            return "unknown", 0.0
        values = self.detector.compute_language_confidence_values(text[:LANGUAGE_SAMPLE_CHARS])
        if not values:
            return "unknown", 0.0
        top = values[0]
        return top.language.iso_code_639_1.name.lower(), round(top.value, 4)


def has_merged_cells(node: Any) -> bool:
    if isinstance(node, list):
        return any(has_merged_cells(item) for item in node)
    if not isinstance(node, dict):
        return False
    cells = node.get("cells")
    if isinstance(cells, list) and any(
        isinstance(cell, dict) and (cell.get("vm") in MERGE_CONTINUATIONS or "span" in cell)
        for cell in cells
    ):
        return True
    return any(has_merged_cells(value) for value in node.values())


def facets(ir: dict[str, Any]) -> dict[str, bool]:
    stats = ir["stats"]
    protection = ir["meta"].get("protection")

    def counted(*keys: str) -> bool:
        return any(stats.get(key, 0) for key in keys)

    return {
        "hasTrackedChanges": counted(*TRACKED_CHANGES),
        "hasMergedCells": has_merged_cells(
            [ir[key] for key in ("body", "parts", "footnotes", "endnotes", "comments")]
        ),
        "hasNestedTables": counted("nested_tables"),
        "hasContentControls": counted("sdt"),
        "hasFields": any(stats.get("fields", {}).values()),
        "hasTextBoxes": counted("textboxes"),
        "hasFootnotes": counted("footnotes", "endnotes"),
        "hasComments": counted("comments"),
        "hasRtl": counted("rtl_paragraphs"),
        "hasEquations": counted("equations"),
        "isProtected": bool(protection) and protection != "none",
    }


def page_count(ir: dict[str, Any]) -> int | None:
    pages = ir["meta"].get("pages", "")
    return int(pages) if PAGE_COUNT.fullmatch(pages) else None


def doc_props(ir: dict[str, Any]) -> dict[str, str]:
    props = {key: ir["meta"].get(key) for key in DOC_PROPS}
    if props["template"]:
        props["template"] = re.split(r"[\\/]", props["template"])[-1]
    return {key: value for key, value in props.items() if value}


def extract(detector: LanguageDetector, path: Path, time_limit: float) -> dict[str, Any]:
    ir = compile_docx(path, time_limit=time_limit)
    text = faithful(ir)
    if not text.strip():
        text = ""
    language, confidence = detector.detect(text)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    document = docling_document(ir, path.stem, digest)
    return {
        "text": text,
        "wordCount": len(text.split()),
        "charCount": len(text),
        "tableCount": ir["stats"].get("tables", 0),
        "imageCount": ir["stats"].get("images", 0),
        "language": language,
        "languageConfidence": confidence,
        "extraction": document.export_to_dict(),
        "pageCount": page_count(ir),
        "sectionCount": ir["stats"].get("sections", 0),
        "facets": facets(ir),
        "docProps": doc_props(ir),
        "extractor": EXTRACTOR,
    }


def answer(detector: LanguageDetector, file_path: str, time_limit: float) -> dict[str, Any]:
    path = Path(file_path)
    if not path.exists():
        return {"success": False, "error": f"File not found: {file_path}"}
    started = time.monotonic()
    try:
        return {"success": True, **extract(detector, path, time_limit)}
    except Exception as e:
        if time.monotonic() - started > time_limit:
            error = f"Document processing timed out after {time_limit:g}s"
        elif isinstance(e, PackageError):
            error = f"Unreadable document: {e}"
        else:
            error = f"{type(e).__name__}: {e}"
        return {"success": False, "error": error}


def main() -> None:
    time_limit = float(sys.argv[1])
    print(json.dumps({"ready": True}), flush=True)
    detector = LanguageDetector()
    serve(
        sys.argv[2],
        {"extractor": EXTRACTOR},
        lambda file_path: answer(detector, file_path, time_limit),
    )


if __name__ == "__main__":
    main()
