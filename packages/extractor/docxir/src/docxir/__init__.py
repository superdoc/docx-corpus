"""docxir: compiles OOXML word-processing documents into a typed IR and writes text targets."""

from .backends import faithful, markdown, words
from .digest import DIGEST_VERSION, view_digest
from .frontend import compile_docx
from .package import PackageError

__all__ = [
    "DIGEST_VERSION",
    "PackageError",
    "compile_docx",
    "faithful",
    "markdown",
    "view_digest",
    "words",
]
