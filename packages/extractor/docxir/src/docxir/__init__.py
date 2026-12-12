"""docxir: compiles OOXML word-processing documents into a typed IR and writes text targets."""

from .backends import faithful, markdown, words
from .frontend import compile_docx
from .package import PackageError

__all__ = ["PackageError", "compile_docx", "faithful", "markdown", "words"]
