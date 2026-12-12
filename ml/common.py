"""
Shared utilities for the classification pipeline.
DB connection, text fetching, and common helpers.
"""

import json
import os
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import psycopg2
from dotenv import load_dotenv

# Load .env from project root
env_path = Path(__file__).parent.parent / ".env"
load_dotenv(env_path)

DEFAULT_TEXT_BASE_URL = "https://docxcorp.us/extracted"
TEXT_BASE_URL = (os.getenv("EXTRACTED_TEXT_BASE_URL") or DEFAULT_TEXT_BASE_URL).rstrip("/")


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


def fetch_document_text(doc_id: str, max_chars: int = 2000) -> str:
    """Fetch extracted text for a document; raises when the request fails."""
    url = f"{TEXT_BASE_URL}/{doc_id}.txt"
    req = urllib.request.Request(url, headers={"User-Agent": "docx-classifier/2.0"})
    with urllib.request.urlopen(req, timeout=15) as response:
        return response.read().decode("utf-8")[:max_chars]


def fetch_texts(
    doc_ids: list[str], max_chars: int = 2000, max_workers: int = 20
) -> tuple[dict[str, str], dict[str, str]]:
    """Fetch text for documents in parallel: texts by id, and why each other id failed."""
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
    """Fetch text for multiple documents in parallel; a failed fetch gives an empty string."""
    texts, _ = fetch_texts(doc_ids, max_chars, max_workers)
    return {doc_id: texts.get(doc_id, "") for doc_id in doc_ids}


# Classifiers share the lock that serving takes exclusively. Discover the
# rows in a separate statement so a wait sees newly committed corrections.
# A label can retire a clean copy outside the batch, so lock those copies too.
LOCK_LABEL_ROWS = """
    SELECT pg_advisory_xact_lock_shared(hashtextextended('docx-corpus:serving', 0));
    WITH batch AS (SELECT unnest(%s::text[]) AS id)
    SELECT id FROM documents
    WHERE status = 'uploaded' AND id IN (
        SELECT id FROM batch
        UNION
        SELECT corrected_id FROM document_corrections
        JOIN batch ON raw_id = batch.id
        WHERE status = 'corrected'
    )
    ORDER BY id FOR NO KEY UPDATE
"""


def save_labels_to_db(labels: list[dict], batch_size: int = 500) -> int:
    """
    Save classification labels to the database.

    Each label dict: {id, document_type, document_topic, confidence, model}
    """
    conn = get_db_connection()
    total = 0
    try:
        with conn.cursor() as cur:
            for i in range(0, len(labels), batch_size):
                batch = labels[i : i + batch_size]
                cur.execute(LOCK_LABEL_ROWS, ([label["id"] for label in batch],))
                for label in batch:
                    cur.execute(
                        """
                        UPDATE documents SET
                            document_type = %s,
                            document_topic = %s,
                            classification_confidence = %s,
                            classification_model = %s,
                            classified_at = NOW()
                        WHERE id = %s AND status = 'uploaded'
                        """,
                        (
                            label["document_type"],
                            label["document_topic"],
                            label["confidence"],
                            label["model"],
                            label["id"],
                        ),
                    )
                    total += cur.rowcount
                conn.commit()
    finally:
        conn.close()
    return total
