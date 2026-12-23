-- Migration 028: a guestbook refusal is a failure retrying cannot fix
--
-- A Dataverse file whose download needs a guestbook response answers HTTP 400,
-- and the corpus never submits one. The Dataverse source recorded that as
-- warc_forbidden, which is retryable, so `corpus run --retry-failed` would ask
-- for those files again on every run and be refused every time. This adds
-- access_guestbook_required, a fetch failure that is not retryable, which the
-- source now records, and relabels the captures it already recorded: failed
-- Dataverse captures whose error_detail is the skip message
-- packages/scraper/src/sources/dataverse/index.ts writes for a guestbook.
--
-- Retry selection reads retryable from FAILURE_REASONS in
-- packages/shared/src/failure-reasons.ts, by each capture's failure_reason, so
-- the relabelled rows stop being retried once this runs; the table keeps the
-- same codes. Apply it before or with the deploy of the Dataverse source that
-- records the new code: until then, its failure_reason foreign key refuses the
-- code. Rerun the file after that deploy if the old source recorded more
-- guestbook refusals in between.
--
-- Only failed captures change, and a failed capture has document_id NULL
-- (unsettled_has_no_document), so unpublish_updated_captures (migration 026)
-- finds no document to check and no visibility changes. documents holds no
-- such failure: the source runner writes a documents row only for a stored
-- file.
--
-- Locks: the UPDATE takes row locks on the relabelled captures only, and every
-- statement waits at most 5 seconds for a lock. Rerunning this file is safe:
-- the code is inserted only if missing, and a relabelled row no longer matches.
--
-- Undo (after reverting the Dataverse source):
--   UPDATE captures SET failure_reason = 'warc_forbidden'
--     WHERE failure_reason = 'access_guestbook_required';
--   DELETE FROM failure_reasons WHERE code = 'access_guestbook_required';

SET lock_timeout = '5s';

BEGIN;

INSERT INTO failure_reasons (code, category, retryable, description) VALUES
  ('access_guestbook_required', 'fetch', false, 'The source requires a guestbook response before download, which the corpus does not submit')
ON CONFLICT (code) DO NOTHING;

UPDATE captures SET failure_reason = 'access_guestbook_required'
WHERE source = 'dataverse'
  AND outcome = 'failed'
  AND failure_reason = 'warc_forbidden'
  AND document_id IS NULL
  AND error_detail LIKE 'skipped: file % needs a guestbook response, which the corpus does not submit (%';

COMMIT;

RESET lock_timeout;
