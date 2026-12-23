-- Migration 036: fetch again the files rejected for bytes after the zip archive
--
-- Until the scraper trimmed them (migration 035), a .docx followed by extra
-- bytes was rejected with 'File is corrupt: unexpected bytes after the zip
-- archive', code invalid_excess_bytes, which is not retryable. Most of those
-- files are complete archives the scraper now trims, checks and stores. This
-- makes the rejections retryable, so --retry-failed fetches them again:
--
--   documents: corpus scrape's failed- rows with that message and
--     is_valid_docx false get is_valid_docx NULL, content not known to be
--     invalid. getPermanentlyFailedUrlHashes then no longer counts their URLs,
--     and `corpus scrape --crawl <id> --fetch lambda --retry-failed` fetches
--     them. Quarantined stored files (sha256 ids, 'stored file is corrupt: ...')
--     are left as they are.
--   captures: failed captures corpus run recorded (locator set) with
--     invalid_excess_bytes get legacy_unclassified_valid, which
--     `corpus run --retry-failed` retries. The captures `corpus captures
--     backfill` wrote for corpus scrape's rows (locator NULL) are left as they
--     are: corpus scrape reads documents, and the backfill rewrites them from
--     documents. Run the backfill after the re-fetch, not between this file and
--     it: the backfill ranks a retryable failure above a permanent one, so a
--     capture it relabelled retryable before the re-fetch would not give way
--     to a second rejection.
--
-- A file the new scraper still cannot repair is rejected again with
-- invalid_excess_bytes, which is not retryable, so it is fetched once more and
-- not again. Run this after deploying the scraper and the cc-fetch Lambda that
-- trim. An older one refetching these rows would reject them again; rerun the
-- file then. Rerunning it is safe: a relabelled row no longer matches.
--
-- Only failed rows change. A failed capture has document_id NULL
-- (unsettled_has_no_document), so unpublish_updated_captures (migration 026)
-- changes no visibility. Every statement waits at most 5 seconds for a lock.
--
-- Count first, read-only:
--   SELECT count(*) FROM documents
--   WHERE status = 'failed' AND id LIKE 'failed-%' AND is_valid_docx IS FALSE
--     AND error_message LIKE '%unexpected bytes after the zip archive%';
--   SELECT source, count(*) FROM captures
--   WHERE outcome = 'failed' AND failure_reason = 'invalid_excess_bytes'
--     AND locator IS NOT NULL
--   GROUP BY 1;

SET lock_timeout = '5s';

BEGIN;

UPDATE documents SET is_valid_docx = NULL
WHERE status = 'failed'
  AND id LIKE 'failed-%'
  AND is_valid_docx IS FALSE
  AND error_message LIKE '%unexpected bytes after the zip archive%';

UPDATE captures SET failure_reason = 'legacy_unclassified_valid'
WHERE outcome = 'failed'
  AND failure_reason = 'invalid_excess_bytes'
  AND document_id IS NULL
  AND locator IS NOT NULL;

COMMIT;

RESET lock_timeout;
