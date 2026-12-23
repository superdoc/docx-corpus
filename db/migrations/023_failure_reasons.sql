-- Migration 023: name every reason a capture can fail
--
-- Failures are told apart today only by documents.error_message, free text
-- whose wording has changed over time. failure_reasons gives each reason a
-- code, a category and whether fetching the URL again may succeed. The codes
-- are FAILURE_REASONS in packages/shared/src/failure-reasons.ts, whose
-- failureReasonOf maps every message the scraper has written to one of them.
-- retryable is false exactly where the scraper writes is_valid_docx = false,
-- so it keeps today's rule: --retry-failed skips a URL only when every
-- failure of it, in any crawl, is content that is not a docx. Nothing reads
-- the table yet.
--
-- The table is new and nothing references it, so no lock on documents is
-- taken. Rerunning this file is safe: the table is created only if missing
-- and existing codes are left as they are.
--
-- Undo:
--   DROP TABLE failure_reasons;

SET lock_timeout = '5s';

BEGIN;

CREATE TABLE IF NOT EXISTS failure_reasons (
    code TEXT PRIMARY KEY,
    category TEXT NOT NULL,                            -- fetch | invalid | infra | legacy
    retryable BOOLEAN NOT NULL,                        -- false only for content that is not a docx, as is_valid_docx = false
    description TEXT NOT NULL,
    CONSTRAINT valid_failure_category CHECK (category IN ('fetch', 'invalid', 'infra', 'legacy'))
);

INSERT INTO failure_reasons (code, category, retryable, description) VALUES
  ('warc_forbidden', 'fetch', true, 'Common Crawl refused the WARC read with HTTP 403'),
  ('warc_throttled', 'fetch', true, 'Common Crawl throttled the WARC read (HTTP 429, 503 or SlowDown)'),
  ('warc_http_error', 'fetch', true, 'The WARC read failed with another HTTP error'),
  ('warc_not_found', 'fetch', true, 'The WARC file or byte range does not exist (HTTP 404 or 416)'),
  ('warc_network', 'fetch', true, 'The WARC read failed or timed out without an HTTP status'),
  ('deadline_exceeded', 'fetch', true, 'The cc-fetch invocation ran out of time before the read finished'),
  ('warc_unparseable', 'fetch', true, 'The WARC record or its locator could not be parsed'),
  ('invalid_too_small', 'invalid', false, 'File too small to be valid docx'),
  ('invalid_not_zip', 'invalid', false, 'Not a valid ZIP file (wrong magic bytes)'),
  ('invalid_truncated', 'invalid', false, 'File is truncated: no end of central directory'),
  ('invalid_truncated_at_cap', 'invalid', false, 'File is truncated at Common Crawl''s 5 MiB limit'),
  ('invalid_excess_bytes', 'invalid', false, 'File is corrupt: unexpected bytes after the zip archive'),
  ('invalid_bad_central_directory', 'invalid', false, 'File is corrupt: unreadable central directory'),
  ('invalid_integrity', 'invalid', false, 'File is corrupt: zip integrity check failed'),
  ('invalid_no_content_types', 'invalid', false, 'Missing [Content_Types].xml'),
  ('invalid_no_document', 'invalid', false, 'Missing word/document.xml'),
  ('invalid_warc_truncated', 'invalid', false, 'Common Crawl cut the record short (WARC-Truncated)'),
  ('stage_upload_failed', 'infra', true, 'The cc-fetch Lambda could not stage the file in incoming/'),
  ('source_unavailable', 'infra', true, 'The cc-fetch invocation failed or the scrape stopped before it'),
  ('source_protocol_error', 'infra', true, 'cc-fetch returned a result the scraper could not read'),
  ('store_failed', 'infra', true, 'Storing the file in R2 failed'),
  ('record_failed', 'infra', true, 'Recording the stored file in the database failed'),
  ('stored_truncated', 'legacy', true, 'A stored file has no end of central directory (migration 014)'),
  ('stored_corrupt_integrity', 'legacy', true, 'A stored file fails the zip integrity check (migration 014)'),
  ('stored_excess_bytes', 'legacy', true, 'A stored file has unexpected bytes after the zip archive (migration 014)'),
  ('legacy_not_uploaded', 'legacy', true, 'A valid docx a backfill found was never uploaded'),
  ('legacy_unclassified_valid', 'legacy', true, 'A failure message no other code matches, on content not known to be invalid'),
  ('legacy_unclassified_invalid', 'legacy', false, 'A failure message no other code matches, on content known to be invalid')
ON CONFLICT (code) DO NOTHING;

COMMIT;

RESET lock_timeout;
