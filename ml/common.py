"""
Shared utilities for the classification pipeline.
DB connection, text fetching, label writes, and common helpers.
"""

import json
import os
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from functools import cache
from pathlib import Path

import psycopg2
from dotenv import load_dotenv

from label_store import Labeler, write_labels
from stored_text import TextStore

# Load .env from project root
env_path = Path(__file__).parent.parent / ".env"
load_dotenv(env_path)

# When set, public documents' text is fetched from here instead of the bucket.
TEXT_BASE_URL = (os.getenv("EXTRACTED_TEXT_BASE_URL") or "").rstrip("/")


def get_db_connection():
    """Create a connection to the PostgreSQL database."""
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise ValueError("DATABASE_URL environment variable not set")
    return psycopg2.connect(database_url)


def load_taxonomy(path: str | Path | None = None) -> dict:
    """Load taxonomy from JSON file."""
    if path is None:
        path = Path(__file__).parent / "taxonomy.json"
    with open(path) as f:
        return json.load(f)


@cache
def text_store() -> TextStore:
    """The bucket's TextStore, made once; raises ValueError without R2 credentials."""
    return TextStore.from_env()


def fetch_document_text(doc_id: str, max_chars: int = 2000) -> str:
    """Fetch a document's text from TEXT_BASE_URL; raises when the request fails."""
    url = f"{TEXT_BASE_URL}/{doc_id}.txt"
    req = urllib.request.Request(url, headers={"User-Agent": "docx-classifier/2.0"})
    with urllib.request.urlopen(req, timeout=15) as response:
        return response.read().decode("utf-8")[:max_chars]


def fetch_texts(
    doc_ids: list[str], max_chars: int = 2000, max_workers: int = 20
) -> tuple[dict[str, str], dict[str, str]]:
    """Fetch public documents' text in parallel, from the bucket unless
    TEXT_BASE_URL is set: texts by id, and why each other id failed."""
    if not TEXT_BASE_URL:
        docs: list[tuple[str, str, str | None]] = [(doc_id, "public", None) for doc_id in doc_ids]
        return text_store().fetch_texts(docs, max_chars, max_workers)
    texts: dict[str, str] = {}
    errors: dict[str, str] = {}

    def fetch_one(doc_id: str) -> tuple[str, str | None, str | None]:
        try:
            return doc_id, fetch_document_text(doc_id, max_chars), None
        except Exception as e:
            return doc_id, None, f"{TEXT_BASE_URL}/{doc_id}.txt: {type(e).__name__}: {e}"

    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        for doc_id, text, error in executor.map(fetch_one, doc_ids):
            if error is None and text is not None:
                texts[doc_id] = text
            else:
                errors[doc_id] = error or "no text"
    return texts, errors


def fetch_documents_text_parallel(
    doc_ids: list[str], max_chars: int = 2000, max_workers: int = 20
) -> dict[str, str]:
    """fetch_texts, with an empty string for a failed fetch."""
    texts, _ = fetch_texts(doc_ids, max_chars, max_workers)
    return {doc_id: texts.get(doc_id, "") for doc_id in doc_ids}


def save_labels_to_db(labels: list[dict], labeler: Labeler, batch_size: int = 500) -> int:
    """
    Record a classifier's labels and make them the documents' current labels.
    Returns how many documents were labeled.

    Each label dict: {id, document_type, document_topic, type_confidence,
    topic_confidence, confidence}, where confidence is the lower of the two.
    """
    conn = get_db_connection()
    total = 0
    try:
        with conn.cursor() as cur:
            for i in range(0, len(labels), batch_size):
                total += write_labels(cur, labeler, labels[i : i + batch_size], current=True)
                conn.commit()
    finally:
        conn.close()
    return total
