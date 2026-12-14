"""
Label writes (migration 020). Every label goes into labels, which is never
updated, with the labeler that produced it. A classifier's label also becomes
the document's current label in documents' label columns, in the same
transaction.

Standard library and psycopg2 only, so classify.py's Modal workers can ship it.
"""

import hashlib
import json
from dataclasses import dataclass

from psycopg2.extras import Json, execute_values

# The taxonomy documents' label columns and their CHECK constraints hold.
COMPAT_TAXONOMY_VERSION = "2.0.0"

# A label can retire a clean copy outside the batch, so lock those copies too.
LOCK_LABEL_ROWS = """
    WITH batch AS (SELECT unnest(%s::text[]) AS id)
    SELECT id FROM documents
    WHERE status = 'uploaded' AND id IN (
        SELECT id FROM batch
        UNION
        SELECT d.served_sha256 FROM documents d JOIN batch ON d.id = batch.id
        WHERE d.served_sha256 <> d.id
    )
    ORDER BY id FOR NO KEY UPDATE
"""

# Keep the published raw ID and retire a listed clean copy of the same bytes,
# but only when that leaves a classified document in the catalog if there was
# one before. The lowest uploaded public raw ID serving the copy's bytes is
# kept: a private raw ID is not published, so it never retires a copy. The
# retired copy records the kept ID in canonical_id (migration 024).
RETIRE_SERVED_COPIES = """
    WITH batch AS (SELECT unnest(%s::text[]) AS id),
    copies AS (
        SELECT id FROM batch
        UNION
        SELECT d.served_sha256 FROM documents d JOIN batch ON d.id = batch.id
        WHERE d.served_sha256 <> d.id
    ),
    kept AS (
        SELECT DISTINCT ON (raw.served_sha256)
               raw.served_sha256 AS copy_id, raw.id, raw.document_type
        FROM documents raw JOIN copies ON raw.served_sha256 = copies.id
        WHERE raw.status = 'uploaded' AND raw.visibility = 'public'
          AND raw.id <> raw.served_sha256
        ORDER BY raw.served_sha256, raw.id
    )
    UPDATE documents AS copy
    SET status = 'retired', canonical_id = kept.id
    FROM kept
    WHERE copy.id = kept.copy_id AND copy.status = 'uploaded'
      AND (kept.document_type IS NOT NULL OR copy.document_type IS NULL)
"""

UPLOADED = "SELECT id FROM documents WHERE status = 'uploaded' AND id = ANY(%s)"

RECORDED = """
    SELECT document_id FROM labels
    WHERE labeler = %s AND taxonomy_version = %s AND config IS NOT DISTINCT FROM %s
      AND document_id = ANY(%s)
"""

INSERT_LABELS = """
    INSERT INTO labels (
        document_id, labeler, taxonomy_version, type, type_secondary, type_confidence,
        topic, topic_secondary, topic_confidence, issuer, issuer_secondary, issuer_confidence,
        is_template, confidence, rationale, input_view, config
    ) VALUES %s
"""

UPDATE_CURRENT = """
    UPDATE documents SET
        document_type = %s,
        document_topic = %s,
        classification_confidence = %s,
        classification_model = %s,
        classified_at = NOW()
    WHERE id = %s AND status = 'uploaded'
"""


@dataclass(frozen=True)
class Labeler:
    """Who labels, against which taxonomy, from what text, and how."""

    name: str
    taxonomy_version: str
    input_view: str | None = None
    config: dict | None = None


def sha256_json(value) -> str:
    """SHA-256 of value as canonical JSON."""
    canonical = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def label_row(labeler: Labeler, label: dict) -> tuple:
    """The labels row of one label dict: {id, document_type, document_topic,
    issuer, *_secondary, *_confidence, is_template, confidence, rationale}."""
    return (
        label["id"],
        labeler.name,
        labeler.taxonomy_version,
        label.get("document_type"),
        label.get("type_secondary"),
        label.get("type_confidence"),
        label.get("document_topic"),
        label.get("topic_secondary"),
        label.get("topic_confidence"),
        label.get("issuer"),
        label.get("issuer_secondary"),
        label.get("issuer_confidence"),
        label.get("is_template"),
        label.get("confidence"),
        label.get("rationale"),
        labeler.input_view,
        Json(labeler.config) if labeler.config is not None else None,
    )


def write_labels(cur, labeler: Labeler, labels: list[dict], current: bool) -> int:
    """Record labels of uploaded documents and, if current, make them the
    documents' current labels. Returns how many documents were labeled; the
    rest are no longer uploaded. Commit afterwards."""
    if current and labeler.taxonomy_version != COMPAT_TAXONOMY_VERSION:
        raise ValueError(
            f"documents' label columns hold taxonomy {COMPAT_TAXONOMY_VERSION},"
            f" not {labeler.taxonomy_version}"
        )
    ids = [label["id"] for label in labels]
    cur.execute(LOCK_LABEL_ROWS if current else UPLOADED, (ids,))
    uploaded = {row[0] for row in cur.fetchall()}
    labels = [label for label in labels if label["id"] in uploaded]
    if current:
        for label in labels:
            cur.execute(
                UPDATE_CURRENT,
                (
                    label["document_type"],
                    label["document_topic"],
                    label["confidence"],
                    labeler.name,
                    label["id"],
                ),
            )
        # A label can retire another document of the batch, before or after
        # that document's own update.
        cur.execute(RETIRE_SERVED_COPIES, ([label["id"] for label in labels],))
        cur.execute(UPLOADED, ([label["id"] for label in labels],))
        uploaded = {row[0] for row in cur.fetchall()}
        labels = [label for label in labels if label["id"] in uploaded]
    if not labels:
        return 0
    execute_values(cur, INSERT_LABELS, [label_row(labeler, label) for label in labels])
    return len(labels)


def record_new_labels(cur, labeler: Labeler, labels: list[dict]) -> int:
    """Record the labels labeler has not recorded yet with the same taxonomy
    and config, without making them current. Rerunning it adds nothing.
    Returns how many were recorded. Commit afterwards."""
    ids = [label["id"] for label in labels]
    config = Json(labeler.config) if labeler.config is not None else None
    cur.execute(RECORDED, (labeler.name, labeler.taxonomy_version, config, ids))
    recorded = {row[0] for row in cur.fetchall()}
    return write_labels(cur, labeler, [lb for lb in labels if lb["id"] not in recorded], False)
