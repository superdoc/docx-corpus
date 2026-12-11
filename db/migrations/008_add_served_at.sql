-- Migration 008: in-place serve checkpoint for corrected objects
--
-- Background: the additive backfill (migration 006 / republish_corrected_objects.py)
-- wrote clean bytes to documents/{corrected_id}.docx but deliberately left the
-- buggy documents/{raw_id}.docx untouched. Every consumer surface (website,
-- /v1 API, manifest.txt, HuggingFace export) addresses files by raw_id, so
-- downloads still served the broken bytes.
--
-- The follow-up (serve_corrected_inplace.py) overwrites each
-- documents/{raw_id}.docx in place with its corrected bytes via a server-side
-- copy from documents/{corrected_id}.docx. Nothing is re-keyed: the URL, the
-- documents-table id, extracted/{raw_id}.txt, the embedding, and the
-- classification all stay valid because the trailing bytes sit after the ZIP
-- EOCD and never affected extracted content. served_at records when that
-- overwrite happened.
--
--   served_at IS NULL  -> raw key still holds the original (buggy) bytes
--   served_at NOT NULL -> raw key overwritten with corrected bytes at that time
--
-- Only status='corrected' rows are ever served; already_clean / skipped / error
-- rows have no corrected object to copy and keep served_at NULL forever.

ALTER TABLE document_corrections
  ADD COLUMN IF NOT EXISTS served_at TIMESTAMPTZ;

-- Resume checkpoint: the sweep repeatedly selects corrected rows that haven't
-- been served yet, ordered by raw_id. This partial index keeps that scan cheap
-- as the unserved set drains toward empty.
CREATE INDEX IF NOT EXISTS idx_document_corrections_unserved
  ON document_corrections(raw_id)
  WHERE status = 'corrected' AND served_at IS NULL;
