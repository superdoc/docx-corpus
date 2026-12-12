#!/usr/bin/env python3
"""Persistent DOCX extraction server using docxir.

Takes the time limit for each document, in seconds, as its only argument. Reads file paths
from stdin, one per line, and writes one JSON line per document to stdout: the faithful text,
its word and character counts, the table and image counts, the detected language, the document
as a DoclingDocument, and the extractor's name and version. A document that fails after its
time limit has passed is reported as timed out, in the same words as the worker's own timeout.
"""

import hashlib
import json
import sys
import time
from importlib.metadata import version
from pathlib import Path
from typing import Any

from docling_json import docling_document
from docxir import PackageError, compile_docx, faithful
from lingua import LanguageDetectorBuilder

EXTRACTOR = f"docxir/{version('docxir')}"
LANGUAGE_SAMPLE_CHARS = 2000
LANGUAGE_MIN_CHARS = 50


class LanguageDetector:
    def __init__(self):
        self.detector = LanguageDetectorBuilder.from_all_languages().build()

    def detect(self, text: str) -> tuple[str, float]:
        if not text or len(text) < LANGUAGE_MIN_CHARS:
            return "unknown", 0.0
        values = self.detector.compute_language_confidence_values(text[:LANGUAGE_SAMPLE_CHARS])
        if not values:
            return "unknown", 0.0
        top = values[0]
        return top.language.iso_code_639_1.name.lower(), round(top.value, 4)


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


def respond(value: dict[str, Any]) -> None:
    print(json.dumps(value), flush=True)


def main() -> None:
    time_limit = float(sys.argv[1])
    respond({"ready": True})
    detector = LanguageDetector()
    respond({"initialized": True})

    for line in sys.stdin:
        file_path = line.strip()
        if file_path:
            respond(answer(detector, file_path, time_limit))


if __name__ == "__main__":
    main()
