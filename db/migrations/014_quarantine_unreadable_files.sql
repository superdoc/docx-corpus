-- Migration 014: take unreadable stored files out of the public catalog
--
-- Run only after the owner approves. It changes data, not the schema.
--
-- What it changes: uploaded documents whose stored file both
--   1. was flagged by scripts/republish_corrected_objects.py, which recorded a
--      document_corrections row with status 'skipped' and reason
--        'no-eocd'         the file is truncated: no zip end of central directory
--        'testzip-failed'  the zip fails Python's integrity check
--        'excess-differs'  unexpected bytes follow the end of the zip
--   2. and was rejected by extraction: extraction_error is
--      'Input document <id>.docx is not valid.'
-- get status 'failed' and an error_message saying why. Only rows whose
-- error_message is NULL are changed, so undoing it restores them exactly.
-- 'excess-differs' files can still be readable, so they are only changed when
-- extraction rejected them too, like the others.
--
-- The API, manifest, site and Hugging Face export list only status 'uploaded',
-- so these documents leave the counts, listings and exports once each is
-- rebuilt: the API within its one-hour cache, manifest.txt at the next
-- `corpus scrape` or `corpus takedown --delete`, the site at its next deploy,
-- and the dataset at the next ml/export-hf.py run. No file is
-- deleted: documents/<id>.docx stays in R2 and its URL keeps working.
-- `corpus takedown` still finds and deletes these files.
--
-- Count first (expected: at most the 32,839 rejected by extraction):
--   SELECT c.reason, COUNT(*) FROM documents d
--   JOIN document_corrections c ON c.raw_id = d.id
--   WHERE d.status = 'uploaded' AND d.error_message IS NULL
--     AND d.extraction_error LIKE 'Input document %.docx is not valid.'
--     AND c.status = 'skipped'
--     AND c.reason IN ('no-eocd', 'testzip-failed', 'excess-differs')
--   GROUP BY c.reason;
--
-- Undo:
--   UPDATE documents SET status = 'uploaded', error_message = NULL
--   WHERE status = 'failed' AND error_message IN (
--     'stored file is truncated: no end of central directory',
--     'stored file is corrupt: zip integrity check failed',
--     'stored file is corrupt: unexpected bytes after the zip archive'
--   );
--
-- Rerunning it is safe: a changed row is no longer 'uploaded'.

BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE documents AS d
SET status = 'failed',
    error_message = CASE c.reason
      WHEN 'no-eocd' THEN 'stored file is truncated: no end of central directory'
      WHEN 'testzip-failed' THEN 'stored file is corrupt: zip integrity check failed'
      WHEN 'excess-differs' THEN 'stored file is corrupt: unexpected bytes after the zip archive'
    END
FROM document_corrections AS c
WHERE c.raw_id = d.id
  AND c.status = 'skipped'
  AND c.reason IN ('no-eocd', 'testzip-failed', 'excess-differs')
  AND d.status = 'uploaded'
  AND d.error_message IS NULL
  AND d.extraction_error LIKE 'Input document %.docx is not valid.';

COMMIT;
