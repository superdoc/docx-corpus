-- Migration 032: record retired copies as status retired with canonical_id
--
-- A stored file retired because another document serves the same bytes was
-- status 'duplicate' with the kept document's id written as prose in
-- error_message, 'duplicate content of <id>'. Migration 024 added the typed
-- form: status 'retired' and canonical_id. Classification now writes it
-- (RETIRE_SERVED_COPIES in ml/label_store.py); this file converts the copies
-- retired before that.
--
-- A row is such a copy when its id is a stored file's SHA-256, its status is
-- 'duplicate' and its error_message is 'duplicate content of <id>'. Only copy
-- retirement wrote that: migration 010, migration 015's triggers until 021_c,
-- and classification since. The legacy scraper's duplicates are left as they
-- are: their ids start with dup-, as they are captures of a file already
-- stored, or they say 'cross-crawl duplicate'. They go with the scraper's
-- documents rows when it moves to captures.
--
-- A copy is converted only when the document it names exists and holds a
-- stored file of its own, as `corpus captures backfill` decides before it sets
-- canonical_id, and canonical_id is unset or already names that document.
-- error_message is cleared: canonical_id holds the kept id. Every other row is
-- left unchanged.
--
-- Count first, read-only; 'copy, converted' is what this file changes:
--   SELECT CASE
--       WHEN d.id !~ '^[0-9a-f]{64}$'
--         THEN 'scraper row, id ' || COALESCE(substring(d.id FROM '^[a-z]+-') || '...', d.id)
--       WHEN d.error_message IS NOT DISTINCT FROM 'cross-crawl duplicate' THEN 'sha256 id, cross-crawl'
--       WHEN d.error_message IS NULL OR d.error_message NOT LIKE 'duplicate content of %'
--         THEN 'sha256 id, other message'
--       WHEN k.id IS NULL THEN 'copy, named document missing'
--       WHEN k.id = d.id OR k.id !~ '^[0-9a-f]{64}$' OR (
--           k.status IN ('uploaded', 'removed', 'quarantined', 'retired')
--           OR (k.status = 'duplicate' AND k.error_message IS DISTINCT FROM 'cross-crawl duplicate')
--           OR (k.status = 'failed' AND k.error_message IN (
--                 'stored file is truncated: no end of central directory',
--                 'stored file is corrupt: zip integrity check failed',
--                 'stored file is corrupt: unexpected bytes after the zip archive'))) IS NOT TRUE
--         THEN 'copy, named document has no stored file'
--       WHEN d.canonical_id IS DISTINCT FROM k.id AND d.canonical_id IS NOT NULL
--         THEN 'copy, canonical_id names another document'
--       ELSE 'copy, converted'
--     END AS kind,
--     count(*) AS rows,
--     count(*) FILTER (WHERE k.served_sha256 = d.id) AS named_serves_its_bytes,
--     count(*) FILTER (WHERE d.canonical_id IS NOT NULL) AS canonical_id_set
--   FROM documents d
--   LEFT JOIN documents k ON d.error_message LIKE 'duplicate content of %'
--     AND k.id = substring(d.error_message FROM 22)
--   WHERE d.status = 'duplicate'
--   GROUP BY 1 ORDER BY 1;
--
-- Run it after the classifier that writes retired is deployed and older
-- classifiers are stopped: one still running writes the old form again.
--
-- Locks: only the rows it changes, in batches of 5,000 by id, each committed
-- on its own and waiting at most 5 seconds for a row lock. It takes no table
-- lock beyond ROW EXCLUSIVE, so reads and writes continue. A batch that fails
-- leaves the batches before it committed. Rerunning this file is safe: it
-- converts only what is still unconverted.
--
-- Undo, once the classifier that writes duplicate is deployed again (this also
-- reverts the copies classification retired since):
--   UPDATE documents SET status = 'duplicate',
--     error_message = 'duplicate content of ' || canonical_id
--   WHERE status = 'retired';

SET lock_timeout = '5s';

DO $$
DECLARE
  after_id TEXT := '';
  batch_end TEXT;
  converted BIGINT := 0;
  changed BIGINT;
BEGIN
  LOOP
    SELECT max(id) INTO batch_end FROM (
      SELECT id FROM documents
      WHERE id > after_id AND status = 'duplicate' AND id ~ '^[0-9a-f]{64}$'
        AND error_message LIKE 'duplicate content of %'
      ORDER BY id
      LIMIT 5000
    ) batch;
    EXIT WHEN batch_end IS NULL;

    UPDATE documents AS copy
    SET status = 'retired', canonical_id = kept.id, error_message = NULL
    FROM documents AS kept
    WHERE copy.id > after_id AND copy.id <= batch_end
      AND copy.status = 'duplicate' AND copy.id ~ '^[0-9a-f]{64}$'
      AND copy.error_message LIKE 'duplicate content of %'
      AND kept.id = substring(copy.error_message FROM 22)
      AND kept.id <> copy.id
      AND (copy.canonical_id IS NULL OR copy.canonical_id = kept.id)
      AND kept.id ~ '^[0-9a-f]{64}$'
      AND (
        kept.status IN ('uploaded', 'removed', 'quarantined', 'retired')
        OR (kept.status = 'duplicate' AND kept.error_message IS DISTINCT FROM 'cross-crawl duplicate')
        OR (kept.status = 'failed' AND kept.error_message IN (
          'stored file is truncated: no end of central directory',
          'stored file is corrupt: zip integrity check failed',
          'stored file is corrupt: unexpected bytes after the zip archive'
        ))
      );
    GET DIAGNOSTICS changed = ROW_COUNT;
    converted := converted + changed;
    COMMIT;
    after_id := batch_end;
  END LOOP;
  RAISE NOTICE 'retired % copies', converted;
END
$$;

RESET lock_timeout;
