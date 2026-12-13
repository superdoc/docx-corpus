-- Migration 020: keep every label
--
-- Adds labels, which keeps every label each labeler (the classifier, an LLM,
-- a judge, a person) produced, with who produced it, the taxonomy version, a
-- confidence per axis and what the labeler saw. Nothing updates or deletes a
-- label, except deleting its document, so relabeling a document no longer
-- loses the label it had. It has room for the issuer axis, secondary labels
-- and the template flag of the next taxonomy.
--
-- documents' label columns stay as they are and keep each document's current
-- label, so readers don't change. Import the labels they already hold with
-- `ml/backfill_labels.py --apply`.
--
-- The table is new. Creating its foreign key to documents takes a SHARE ROW
-- EXCLUSIVE lock on documents, which blocks writes, not reads, only while the
-- transaction runs. Rerunning this file is safe.

SET lock_timeout = '5s';

BEGIN;

CREATE TABLE IF NOT EXISTS labels (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    labeler TEXT NOT NULL,                             -- model id, as in documents.classification_model
    taxonomy_version TEXT NOT NULL,                    -- "version" of the taxonomy file, such as 2.0.0
    type TEXT,                                         -- NULL when the labeler did not label this axis
    type_secondary TEXT,
    type_confidence REAL,
    topic TEXT,
    topic_secondary TEXT,
    topic_confidence REAL,
    issuer TEXT,
    issuer_secondary TEXT,
    issuer_confidence REAL,
    is_template BOOLEAN,
    confidence REAL,                                   -- as documents.classification_confidence: the lowest axis confidence
    rationale TEXT,
    input_view TEXT,                                   -- what the labeler saw, such as first_2000_chars
    config JSONB,                                      -- what else shaped the label, such as a prompt hash
    labeled_at TIMESTAMPTZ DEFAULT NOW(),              -- NULL when unknown: labels from before migration 013
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT has_a_label CHECK (
      type IS NOT NULL OR topic IS NOT NULL OR issuer IS NOT NULL OR is_template IS NOT NULL
    ),
    CONSTRAINT valid_confidences CHECK (
      type_confidence BETWEEN 0 AND 1 AND topic_confidence BETWEEN 0 AND 1
      AND issuer_confidence BETWEEN 0 AND 1 AND confidence BETWEEN 0 AND 1
    ),
    CONSTRAINT secondary_after_primary CHECK (
      (type_secondary IS NULL OR (type IS NOT NULL AND type_secondary <> type))
      AND (topic_secondary IS NULL OR (topic IS NOT NULL AND topic_secondary <> topic))
      AND (issuer_secondary IS NULL OR (issuer IS NOT NULL AND issuer_secondary <> issuer))
    ),
    CONSTRAINT confidence_of_a_label CHECK (
      (type_confidence IS NULL OR type IS NOT NULL)
      AND (topic_confidence IS NULL OR topic IS NOT NULL)
      AND (issuer_confidence IS NULL OR issuer IS NOT NULL)
    ),
    CONSTRAINT named_labeler CHECK (labeler ~ '\S' AND taxonomy_version ~ '\S')
);

CREATE INDEX IF NOT EXISTS idx_labels_document_id ON labels(document_id);

CREATE OR REPLACE FUNCTION reject_label_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'labels are append-only: insert a new label instead of changing label %', OLD.id;
END;
$$;

CREATE OR REPLACE TRIGGER labels_append_only
BEFORE UPDATE OR DELETE ON labels
FOR EACH ROW EXECUTE FUNCTION reject_label_change();

COMMIT;

RESET lock_timeout;
