-- Migration 020_labels_takedown: delete the labels of removed documents
--
-- A takedown sets a document's status to removed and keeps its row, so its
-- labels stayed, with any rationale an LLM wrote about the document. Labels
-- stay append-only, except that a removed document's labels can now be
-- deleted: corpus takedown deletes them when it removes the document, and this
-- file deletes those of documents removed before.
--
-- It sorts after 020_labels.sql, which creates labels. Replacing the function
-- takes no lock on a table, and the DELETE locks only the labels it deletes.
-- Rerunning this file is safe.
--
-- Rollback: rerun the CREATE OR REPLACE FUNCTION reject_label_change() of
-- 020_labels.sql. Deleted labels can't be restored.

SET lock_timeout = '5s';

BEGIN;

CREATE OR REPLACE FUNCTION reject_label_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND (
    pg_trigger_depth() > 1
    OR EXISTS (SELECT 1 FROM documents d WHERE d.id = OLD.document_id AND d.status = 'removed')
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'labels are append-only: insert a new label instead of changing label %', OLD.id;
END;
$$;

DELETE FROM labels l
USING documents d
WHERE d.id = l.document_id AND d.status = 'removed';

COMMIT;

RESET lock_timeout;
