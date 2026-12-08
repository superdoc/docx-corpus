-- Migration 010: mark later copies of corrected documents as duplicates
--
-- serve_corrected_inplace.py (migration 008) overwrote documents/{raw_id}.docx
-- with the corrected bytes, whose SHA-256 is corrected_id. Where a later scrape
-- had already stored those same clean bytes as a document of its own
-- (id = corrected_id), the corpus lists one file twice.
--
-- Keep the raw row: its id is the one already published in the Hugging Face
-- dataset and in download URLs. Mark the clean-bytes row a duplicate of it,
-- the way the scraper records captures of content it already has. When several
-- raw rows share one corrected_id, the lowest raw_id is kept, matching
-- getDocument in packages/shared/db.ts.
--
-- A copy is only marked once its raw row's URL serves the corrected bytes
-- (served_at is set), and only if that leaves it in the public catalog: a
-- classified copy stays while its raw row has no document_type.
--
-- Only uploaded copies are touched. Rerunning it marks only the copies that
-- have become eligible since the last run. A copy it skips is listed twice
-- once its raw row is classified or served, so rerun this file after every
-- `corpus classify` run and after any later serve_corrected_inplace.py --commit.

BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE documents AS copy
SET status = 'duplicate',
    error_message = 'duplicate content of ' || kept.raw_id
FROM (
  SELECT DISTINCT ON (c.corrected_id) c.corrected_id, c.raw_id, raw.document_type
  FROM document_corrections c
  JOIN documents raw ON raw.id = c.raw_id AND raw.status = 'uploaded'
  WHERE c.status = 'corrected' AND c.served_at IS NOT NULL
  ORDER BY c.corrected_id, c.raw_id
) AS kept
WHERE copy.id = kept.corrected_id
  AND copy.id <> kept.raw_id
  AND copy.status = 'uploaded'
  AND (kept.document_type IS NOT NULL OR copy.document_type IS NULL);

COMMIT;
