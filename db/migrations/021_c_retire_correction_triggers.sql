-- Migration 021_c: retire the corrected-copy triggers from migration 015
--
-- The triggers retired a separate clean copy when its raw document's
-- correction was served or the raw document was classified. Nothing serves
-- corrections any more: the scraper stopped storing the WARC trailing bytes at
-- 477d1b9 and the serving script is gone. Classification now retires those
-- copies itself (RETIRE_SERVED_COPIES in ml/common.py), from served_sha256,
-- under the same rule: keep the published raw ID, and only retire a copy if
-- that leaves a classified document in the catalog. The scraper finds served
-- bytes through served_sha256 before it stores a copy.
--
-- It refuses, changing nothing, while a correction is stored but not served,
-- because serving it would need the triggers. Run it after 021_b, and stop
-- classifiers older than this file first: they rely on the triggers to retire
-- copies. Rerunning it is safe.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  unserved bigint;
BEGIN
  IF to_regclass('document_corrections') IS NOT NULL THEN
    SELECT count(*) INTO unserved FROM document_corrections
    WHERE status = 'corrected' AND served_at IS NULL;
    IF unserved > 0 THEN
      RAISE EXCEPTION '% corrections are stored but not served; serve or skip them first', unserved;
    END IF;
  END IF;
END
$$;

-- Lock documents first: a scraper write holds it, then reads
-- document_corrections through the trigger.
DROP TRIGGER IF EXISTS reconcile_after_classification ON documents;
DROP TRIGGER IF EXISTS reconcile_after_serving ON document_corrections;
DROP FUNCTION IF EXISTS check_corrected_copy();
DROP FUNCTION IF EXISTS reconcile_corrected_copy(text);

COMMIT;
