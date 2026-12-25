-- Migration 039: fetch again the Common Crawl files our reader misread
--
-- Two mistakes rejected whole files, with codes that are not retryable:
--
--   CC-MAIN-2018-34 stores a stray line break before each body, which the
--     reader took for the start of the file: 'Not a valid ZIP file'.
--   The crawls of 2017 and 2018 mark some records WARC-Truncated although the
--     whole file is there, and the validator trusted the mark without reading
--     the file: 'File is truncated: Common Crawl cut the record short'.
--
-- This sets is_valid_docx to NULL, content not known to be invalid, on corpus
-- scrape's failed- rows for both. getPermanentlyFailedUrlHashes then no longer
-- counts their URLs, and
-- `corpus scrape --crawl <id> --fetch lambda --retry-failed` fetches them.
-- Other crawls rarely have such a mark on a whole file, so their rows are left.
--
-- Most files marked WARC-Truncated really are cut. The new validator rejects
-- those again with the same code, so each is fetched once more and not again.
--
-- Run this after deploying the scraper and the cc-fetch Lambda that read both
-- correctly. An older one refetching these rows would reject them again; rerun
-- the file then. Rerunning it is safe.
--
-- corpus backfill skips the crawls its --state file records complete, so
-- remove the crawls below from that file, or scrape them one by one.
--
-- Captures are left as they are: `corpus captures backfill` records Common
-- Crawl's from documents, so run that after the re-fetch, not before it.
--
-- Count first, read-only:
--   SELECT crawl_id, count(*) FROM documents
--   WHERE status = 'failed' AND id LIKE 'failed-%' AND is_valid_docx IS FALSE
--     AND (
--       (crawl_id = 'CC-MAIN-2018-34' AND error_message LIKE 'Not a valid ZIP file%')
--       OR (crawl_id ~ '^CC-MAIN-201[78]-'
--         AND error_message LIKE 'File is truncated: Common Crawl cut the record short%')
--     )
--   GROUP BY 1 ORDER BY 1;

SET lock_timeout = '5s';

UPDATE documents SET is_valid_docx = NULL
WHERE status = 'failed'
  AND id LIKE 'failed-%'
  AND is_valid_docx IS FALSE
  AND (
    (crawl_id = 'CC-MAIN-2018-34' AND error_message LIKE 'Not a valid ZIP file%')
    OR (
      crawl_id ~ '^CC-MAIN-201[78]-'
      AND error_message LIKE 'File is truncated: Common Crawl cut the record short%'
    )
  );

RESET lock_timeout;
