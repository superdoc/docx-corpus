-- Install the triggers before catching up on copies that became eligible
-- since migration 010. Release the DDL locks before scanning for copies.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Keep the published raw ID and retire the separate clean copy only when
-- that leaves a classified document in the catalog if there was one before.
CREATE OR REPLACE FUNCTION reconcile_corrected_copy(copy_id text)
RETURNS void LANGUAGE sql STRICT AS $$
  UPDATE documents AS copy
  SET status = 'duplicate', error_message = 'duplicate content of ' || kept.raw_id
  FROM (
    SELECT c.raw_id, raw.document_type
    FROM document_corrections c
    JOIN documents raw ON raw.id = c.raw_id AND raw.status = 'uploaded'
    WHERE c.corrected_id = copy_id AND c.status = 'corrected' AND c.served_at IS NOT NULL
    ORDER BY c.raw_id
    LIMIT 1
  ) AS kept
  WHERE copy.id = copy_id AND copy.id <> kept.raw_id
    AND copy.status = 'uploaded'
    AND (kept.document_type IS NOT NULL OR copy.document_type IS NULL);
$$;

CREATE OR REPLACE FUNCTION check_corrected_copy()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'document_corrections' THEN
    -- Keep the correction set stable while classifiers discover and lock
    -- their rows. Classifiers share this lock with one another.
    PERFORM pg_advisory_xact_lock(hashtextextended('docx-corpus:serving', 0));
    -- Take both rows in the same order as a classification batch.
    PERFORM 1 FROM documents WHERE id IN (NEW.raw_id, NEW.corrected_id)
    ORDER BY id FOR NO KEY UPDATE;
    -- An uncommitted insert has no visible row to lock. Share a per-ID
    -- lock with the insert so the second writer sees the first commit.
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.corrected_id, 15));
    PERFORM reconcile_corrected_copy(NEW.corrected_id);
  ELSE
    IF TG_OP = 'INSERT' THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.id, 15));
    END IF;
    PERFORM reconcile_corrected_copy(NEW.id);
    PERFORM reconcile_corrected_copy(corrected_id)
    FROM document_corrections
    WHERE raw_id = NEW.id AND status = 'corrected' AND served_at IS NOT NULL;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER reconcile_after_serving
AFTER INSERT OR UPDATE OF served_at, status, corrected_id ON document_corrections
FOR EACH ROW WHEN (NEW.status = 'corrected' AND NEW.served_at IS NOT NULL)
EXECUTE FUNCTION check_corrected_copy();

CREATE OR REPLACE TRIGGER reconcile_after_classification
AFTER INSERT OR UPDATE OF status, document_type ON documents
FOR EACH ROW WHEN (NEW.status = 'uploaded')
EXECUTE FUNCTION check_corrected_copy();

COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  PERFORM reconcile_corrected_copy(id)
  FROM documents
  WHERE status = 'uploaded' AND id IN (
    SELECT corrected_id FROM document_corrections
    WHERE status = 'corrected' AND served_at IS NOT NULL
  );
END;
$$;

COMMIT;
