"""Safe OPC package access for untrusted .docx files.

The zip and every XML part are untrusted. The guards are limits on the input file size, the
number of entries, each part's inflated size, the inflated bytes read across the whole package
and the compression ratio of large parts. The XML parser resolves no entities, loads no DTD and
never touches the network. Strict OOXML namespaces are rewritten to their Transitional
equivalents before parsing, so the compiler sees one vocabulary.
"""

import lzma
import os
import posixpath
import re
import time
import zipfile
import zlib
from typing import IO

from lxml import etree

MAX_FILE_BYTES = 128 * 1024 * 1024
MAX_ENTRIES = 20_000
MAX_PART_BYTES = 256 * 1024 * 1024
MAX_INFLATED_BYTES = 1024 * 1024 * 1024
MAX_RATIO = 200
RATIO_CHECK_ABOVE = 10 * 1024 * 1024

PARSER = etree.XMLParser(
    resolve_entities=False,
    no_network=True,
    huge_tree=True,
    recover=True,
    load_dtd=False,
    dtd_validation=False,
)

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

STRICT_MAP = [
    (b"http://purl.oclc.org/ooxml/wordprocessingml/main", W.encode()),
    (b"http://purl.oclc.org/ooxml/officeDocument/relationships", R.encode()),
    (
        b"http://purl.oclc.org/ooxml/drawingml/main",
        b"http://schemas.openxmlformats.org/drawingml/2006/main",
    ),
    (
        b"http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing",
        b"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    ),
    (
        b"http://purl.oclc.org/ooxml/drawingml/picture",
        b"http://schemas.openxmlformats.org/drawingml/2006/picture",
    ),
    (
        b"http://purl.oclc.org/ooxml/officeDocument/math",
        b"http://schemas.openxmlformats.org/officeDocument/2006/math",
    ),
    (
        b"http://purl.oclc.org/ooxml/officeDocument/extendedProperties",
        b"http://schemas.openxmlformats.org/officeDocument/2006/extended-properties",
    ),
]
MAIN_TYPES = (
    "wordprocessingml.document.main+xml",
    "wordprocessingml.template.main+xml",
    "ms-word.document.macroEnabled.main+xml",
    "ms-word.template.macroEnabledTemplate.main+xml",
)


class PackageError(Exception):
    pass


class Deadline:
    """Raises PackageError once a document has taken longer than its time limit."""

    def __init__(self, seconds: float | None):
        self.at = None if seconds is None else time.monotonic() + seconds
        self.seconds = seconds

    def check(self) -> None:
        if self.at is not None and time.monotonic() > self.at:
            raise PackageError(f"document took longer than {self.seconds:g}s")


def rel_kind(rel_type):
    """Relationship type reduced to its last segment, so Strict and Transitional compare equal."""
    return rel_type.rstrip("/").rsplit("/", 1)[-1]


def part_key(name):
    """A part name as the package's lookup key: case-insensitive, without a leading slash, with
    backslashes read as forward slashes."""
    return name.replace("\\", "/").lower().lstrip("/")


def source_size(source: str | os.PathLike[str] | IO[bytes]) -> int:
    if isinstance(source, (str, os.PathLike)):
        return os.path.getsize(source)
    position = source.tell()
    size = source.seek(0, os.SEEK_END)
    source.seek(position)
    return size


class Package:
    """An OPC package. A package opened from a part of another, such as an altChunk, shares its
    parent's inflated-bytes budget."""

    def __init__(self, source: str | os.PathLike[str] | IO[bytes], parent: "Package | None" = None):
        try:
            size = source_size(source)
        except OSError as e:
            raise PackageError(f"cannot read file: {e}") from e
        if size > MAX_FILE_BYTES:
            raise PackageError(f"file too large: {size} bytes")
        try:
            self.z = zipfile.ZipFile(source)
        except (zipfile.BadZipFile, OSError) as e:
            raise PackageError(f"not a zip: {e}") from e
        infos = self.z.infolist()
        if len(infos) > MAX_ENTRIES:
            self.z.close()
            raise PackageError(f"too many zip entries: {len(infos)}")
        self.names = {}
        for info in infos:
            key = part_key(info.filename)
            if "\\" not in info.filename or key not in self.names:
                self.names[key] = info.filename
        self.root: Package = self if parent is None else parent.root
        self.inflated = 0
        self.strict = False
        self.content_types = self._content_types()

    def close(self):
        self.z.close()

    def exists(self, name):
        return part_key(name) in self.names

    def read(self, name):
        real = self.names.get(part_key(name))
        if real is None:
            raise KeyError(name)
        info = self.z.getinfo(real)
        if info.file_size > MAX_PART_BYTES:
            raise PackageError(f"part too large: {name} {info.file_size}")
        if (
            info.file_size > RATIO_CHECK_ABOVE
            and info.compress_size
            and info.file_size / info.compress_size > MAX_RATIO
        ):
            raise PackageError(f"compression ratio too high: {name}")
        try:
            with self.z.open(real) as f:
                data = f.read(MAX_PART_BYTES + 1)
        except (
            zipfile.BadZipFile,
            zlib.error,
            lzma.LZMAError,
            OSError,
            EOFError,
            NotImplementedError,
            RuntimeError,
        ) as e:
            raise PackageError(f"cannot inflate {name}: {e}") from e
        if len(data) > MAX_PART_BYTES:
            raise PackageError(f"part too large after inflate: {name}")
        self.root.inflated += len(data)
        self.check_budget()
        return data

    def check_budget(self):
        if self.root.inflated > MAX_INFLATED_BYTES:
            raise PackageError("package inflates to more than the limit")

    def xml(self, name):
        data = self.read(name)
        if b"purl.oclc.org/ooxml" in data[:4096] or b"purl.oclc.org/ooxml/wordprocessingml" in data:
            self.strict = True
            for a, b in STRICT_MAP:
                data = data.replace(a, b)
        try:
            root = etree.fromstring(data, PARSER)
        except etree.XMLSyntaxError as e:
            raise PackageError(f"xml error in {name}: {e}") from e
        if root is None:
            raise PackageError(f"empty xml: {name}")
        return root

    def _content_types(self):
        out = {"default": {}, "override": {}}
        if not self.exists("[Content_Types].xml"):
            return out
        try:
            root = etree.fromstring(self.read("[Content_Types].xml"), PARSER)
        except (PackageError, etree.XMLSyntaxError):
            return out
        if root is None:
            return out
        for el in root:
            tag = etree.QName(el).localname if isinstance(el.tag, str) else ""
            if tag == "Default":
                out["default"][(el.get("Extension") or "").lower()] = el.get("ContentType", "")
            elif tag == "Override":
                part = part_key(el.get("PartName") or "")
                out["override"][part] = el.get("ContentType", "")
        return out

    def content_type(self, name):
        n = part_key(name)
        if n in self.content_types["override"]:
            return self.content_types["override"][n]
        return self.content_types["default"].get(n.rsplit(".", 1)[-1], "")

    def rels(self, part):
        """[(kind, target_path_or_url, external, rid)] for a part ('' = package)."""
        d, b = posixpath.split(part)
        name = posixpath.join(d, "_rels", b + ".rels")
        if not self.exists(name):
            return []
        try:
            root = etree.fromstring(self.read(name), PARSER)
        except (PackageError, etree.XMLSyntaxError):
            return []
        if root is None:
            return []
        out = []
        for rel in root:
            if not isinstance(rel.tag, str) or etree.QName(rel).localname != "Relationship":
                continue
            target = rel.get("Target", "") or ""
            external = rel.get("TargetMode") == "External"
            if not external:
                target = target.replace("\\", "/")
                if target.startswith("/"):
                    target = target.lstrip("/")
                else:
                    target = posixpath.normpath(posixpath.join(d, target))
            out.append((rel_kind(rel.get("Type", "")), target, external, rel.get("Id", "")))
        return out

    def main_part(self):
        for kind, target, ext, _ in self.rels(""):
            if kind == "officeDocument" and not ext and self.exists(target):
                return target
        for n in self.content_types["override"]:
            ct = self.content_types["override"][n]
            if any(ct.endswith(t) for t in MAIN_TYPES) and self.exists(n):
                return self.names[n].replace("\\", "/")
        for cand in ("word/document.xml", "word/document2.xml"):
            if self.exists(cand):
                return self.names[cand].replace("\\", "/")
        for n, real in self.names.items():
            if re.fullmatch(r"word/[^/]*document[^/]*\.xml", n) and "glossary" not in n:
                return real.replace("\\", "/")
        raise PackageError("no main document part")
