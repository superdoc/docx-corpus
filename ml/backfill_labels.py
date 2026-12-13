#!/usr/bin/env python3
"""
Import the labels documents' label columns hold into labels (migration 020),
with classification_model as the labeler and taxonomy 2.0.0.

documents only kept the lower of the two axis confidences, so it goes into
confidence and the per-axis confidences stay NULL. Rows labeled before
migration 013 have no classified_at; their labeled_at stays NULL, unknown.
config records {"imported_from": "documents"}.

A document whose current label labels already holds, imported earlier or
written by classify.py since migration 020, is skipped, so the command is
safe to stop and rerun, and concurrent runs take turns. It walks documents in
id order, in batches that each commit; --after skips the ids a stopped run
finished.

Without --apply it only reports what it would import.

Usage:
    python backfill_labels.py
    python backfill_labels.py --apply
    python backfill_labels.py --apply --after 7f3a...
"""

import argparse
import sys
import time

from common import get_db_connection
from label_store import COMPAT_TAXONOMY_VERSION

DEFAULT_BATCH_SIZE = 5000

LABELED = "d.classification_model IS NOT NULL AND d.status IS DISTINCT FROM 'removed'"
VALID = """
    d.classification_model <> ''
    AND (d.document_type IS NOT NULL OR d.document_topic IS NOT NULL)
    AND (d.classification_confidence IS NULL OR d.classification_confidence BETWEEN 0 AND 1)
"""
NOT_IMPORTED = """
    NOT EXISTS (
        SELECT 1 FROM labels l
        WHERE l.document_id = d.id AND l.labeler = d.classification_model
          AND l.taxonomy_version = %(taxonomy)s
          AND l.type IS NOT DISTINCT FROM d.document_type
          AND l.topic IS NOT DISTINCT FROM d.document_topic
          AND l.confidence IS NOT DISTINCT FROM d.classification_confidence
    )
"""

SURVEY = f"""
    SELECT d.classification_model,
           COUNT(*)::int,
           COUNT(*) FILTER (WHERE d.classified_at IS NULL)::int,
           COUNT(*) FILTER (WHERE NOT ({VALID}))::int,
           COUNT(*) FILTER (WHERE {VALID} AND {NOT_IMPORTED})::int
    FROM documents d
    WHERE d.id > %(after)s AND {LABELED}
    GROUP BY d.classification_model
    ORDER BY d.classification_model
"""

ONE_RUN = "SELECT pg_advisory_xact_lock(hashtextextended('docx-corpus:backfill-labels', 0))"

NEXT_BATCH_END = f"""
    SELECT max(id) FROM (
        SELECT d.id FROM documents d
        WHERE d.id > %(after)s AND {LABELED}
        ORDER BY d.id LIMIT %(limit)s
    ) batch
"""

IMPORT = f"""
    INSERT INTO labels (document_id, labeler, taxonomy_version, type, topic, confidence,
                        config, labeled_at)
    SELECT d.id, d.classification_model, %(taxonomy)s, d.document_type, d.document_topic,
           d.classification_confidence, '{{"imported_from": "documents"}}'::jsonb,
           d.classified_at
    FROM documents d
    WHERE d.id > %(after)s AND d.id <= %(last)s AND {LABELED} AND {VALID} AND {NOT_IMPORTED}
"""


def backfill(conn, apply: bool, batch_size: int, after: str = "", out=print) -> int:
    """Import documents' labels into labels; returns how many were imported."""
    params = {"taxonomy": COMPAT_TAXONOMY_VERSION}
    with conn.cursor() as cur:
        cur.execute(SURVEY, {**params, "after": after})
        survey = cur.fetchall()
    conn.rollback()

    out(
        f"{'classification_model':32} {'labeled':>9} {'no time':>9} {'invalid':>9} {'to import':>9}"
    )
    for model, labeled, untimed, invalid, pending in survey:
        out(f"{model:32} {labeled:>9,} {untimed:>9,} {invalid:>9,} {pending:>9,}")
    pending_total = sum(row[4] for row in survey)
    if any(row[3] for row in survey):
        out(
            "Invalid rows, skipped, have a blank model, no type and no topic,"
            " or a confidence outside [0, 1]."
        )
    if not apply:
        out(f"\nDry run: would import {pending_total:,} labels. Rerun with --apply.")
        return 0
    if not pending_total:
        out("\nNothing to import.")
        return 0

    imported = 0
    start = time.time()
    while True:
        with conn.cursor() as cur:
            cur.execute(ONE_RUN)
            cur.execute(NEXT_BATCH_END, {"after": after, "limit": batch_size})
            row = cur.fetchone()
            last = row[0] if row else None
            if last is None:
                conn.rollback()
                break
            cur.execute(IMPORT, {**params, "after": after, "last": last})
            imported += cur.rowcount
        conn.commit()
        after = last
        rate = imported / max(time.time() - start, 1e-9)
        out(f"  {imported:,} of {pending_total:,} imported, through {last} ({rate:,.0f}/s)")
    out(f"\nImported {imported:,} labels.")
    return imported


def positive_int(value: str) -> int:
    n = int(value)
    if n < 1:
        raise argparse.ArgumentTypeError(f"must be a positive integer, got {value}")
    return n


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Import documents' labels into labels")
    parser.add_argument("--apply", action="store_true", help="Write; without it, a dry run")
    parser.add_argument("--batch-size", type=positive_int, default=DEFAULT_BATCH_SIZE)
    parser.add_argument("--after", default="", help="Start after this document id")
    args = parser.parse_args(argv)
    conn = get_db_connection()
    try:
        backfill(conn, args.apply, args.batch_size, args.after)
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
