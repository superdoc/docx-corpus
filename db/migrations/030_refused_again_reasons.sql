-- Migration 030: settle a WARC read Common Crawl refused twice
--
-- `corpus backfill` scrapes with --retry-failed and keeps a crawl incomplete
-- while any of its records failed for a retryable reason, so a record whose
-- WARC read is refused every time is fetched again on every pass, forever.
-- A 403 or a missing file or range that comes back from Common Crawl's S3
-- bucket through the cc-fetch Lambda, for a record whose last failure in the
-- same crawl was the same, is now recorded under one of these codes, which
-- are not retried. The scraper writes them as error_message prefixes, as
-- REFUSED_AGAIN in packages/shared/src/failure-reasons.ts says; nothing else
-- changes on documents. Throttling, timeouts and 5xx errors stay retryable.
--
-- Only rows are added to failure_reasons, so no lock on documents is taken.
-- Rerunning this file is safe: existing codes are left as they are.
--
-- Undo (once no captures row names them):
--   DELETE FROM failure_reasons
--     WHERE code IN ('warc_forbidden_again', 'warc_not_found_again');

SET lock_timeout = '5s';

BEGIN;

INSERT INTO failure_reasons (code, category, retryable, description) VALUES
  ('warc_forbidden_again', 'fetch', false, 'Common Crawl refused the WARC read through cc-fetch after an earlier 403 in the same crawl'),
  ('warc_not_found_again', 'fetch', false, 'The WARC file or byte range was missing through cc-fetch after an earlier 404 or 416 in the same crawl')
ON CONFLICT (code) DO NOTHING;

COMMIT;

RESET lock_timeout;
