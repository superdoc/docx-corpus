"""A stand-in for extract_server.py in the extractor's TypeScript tests, on fork_server, without
docxir or the language models.

The arguments before the socket path pick how the server starts: die-on-start, garbled,
unready, uninitialized, hang-on-start with a file to write its process ID to, nameless,
bad-pid, which gives its workers' hello a process ID of 0, or quiet, which discards what it
and its workers print. A document's content picks its answer: crash, crash-once with a marker
file, hang with an optional file for its process ID, kill-server, noisy, which prints megabytes
to stdout, incomplete, fail or tracked. Any other content is extracted.
"""

import json
import os
import signal
import sys
import time
from pathlib import Path
from typing import Any

from fork_server import serve

FACETS = (
    "hasTrackedChanges",
    "hasMergedCells",
    "hasNestedTables",
    "hasContentControls",
    "hasFields",
    "hasTextBoxes",
    "hasFootnotes",
    "hasComments",
    "hasRtl",
    "hasEquations",
    "isProtected",
)


def answer(path: str) -> dict[str, Any]:
    behavior, _, arg = Path(path).read_text().partition(":")
    if behavior == "crash" or (behavior == "crash-once" and not Path(arg).exists()):
        if behavior == "crash-once":
            Path(arg).touch()
        os._exit(1)
    if behavior == "hang":
        if arg:
            Path(arg).write_text(str(os.getpid()))
        while True:
            time.sleep(60)
    if behavior == "kill-server":
        os.kill(os.getppid(), signal.SIGKILL)
    if behavior == "noisy":
        print("Some library printed this to stdout. " * 100_000, flush=True)
    if behavior == "incomplete":
        return {"success": True, "text": "missing counts"}
    if behavior == "fail":
        return {"success": False, "error": "Unreadable document: not a zip"}
    return {
        "success": True,
        "text": f"text of {path}",
        "wordCount": 3,
        "charCount": 20,
        "tableCount": 0,
        "imageCount": 0,
        "pageCount": 2,
        "sectionCount": 1,
        "language": "en",
        "languageConfidence": 0.9,
        "extraction": {"name": "doc"},
        "facets": {name: name == "hasTrackedChanges" and behavior == "tracked" for name in FACETS},
        "docProps": {"title": "Doc"},
        "extractor": "fake/1",
    }


def main() -> None:
    mode, socket_path = sys.argv[1:-1], sys.argv[-1]
    if mode[:1] == ["die-on-start"]:
        sys.exit(1)
    if mode == ["garbled"]:
        print("Some library printed this before the server was ready", flush=True)
    print(json.dumps({"ready": mode != ["unready"]}), flush=True)
    if mode == ["uninitialized"]:
        print(json.dumps({"initialized": False}), flush=True)
    if mode[:1] == ["hang-on-start"]:
        Path(mode[1]).write_text(str(os.getpid()))
        while True:
            time.sleep(60)
    if mode == ["quiet"]:
        os.dup2(os.open(os.devnull, os.O_WRONLY), 2)
    hello: dict[str, Any] = {"extractor": "" if mode == ["nameless"] else "fake/1"}
    if mode == ["bad-pid"]:
        hello["pid"] = 0
    serve(socket_path, hello, answer)


if __name__ == "__main__":
    main()
