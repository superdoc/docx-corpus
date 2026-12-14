-- Migration 025: one capture model for every source
--
-- Migration 024 keyed captures on a Common Crawl crawl and URL. The source
-- runner (packages/scraper/src/sources) keys them on a source, a collection
-- and an item, and also records where the item came from, its license,
-- whether it may be published, what the source said its file would be, and
-- how to fetch it again. This file replaces 024's captures and removed_urls
-- with tables for that model, and adds what the runner also keeps:
--
--   captures            one row per source, collection, item and stored
--                       document, NULLS NOT DISTINCT, as in 024: two files
--                       stored under one item each keep a row. Every outcome
--                       without a document (skipped, failed, interrupted, and
--                       a removed or duplicate whose document is gone) has
--                       document_id NULL, so there is at most one such row
--                       per item. For Common Crawl the collection is the
--                       crawl ID and the item key is md5(source_url) in hex,
--                       as the adapter enumerates them; the locator holds
--                       the CDX record (WARC filename, offset and length, and
--                       the digest, which cdx_digest copies out).
--   removals            every takedown: of content (a SHA-256), of a URL in
--                       any source, or of one source's item. url_hash and
--                       captures.url_hash find every capture of a removed URL
--                       across collections and sources, and through their
--                       document_id and sha256 every file stored under it.
--   source_collections  each collection's enumerator version, resume cursor
--                       and completion time.
--   publishable_documents
--                       the uploaded documents with at least one stored or
--                       duplicate capture that may be published and was not
--                       taken down. No reader uses it yet.
--
-- The outcomes are CAPTURE_OUTCOMES in packages/scraper/src/sources/
-- capture-store.ts: 024's seen_url is skipped, and digest_match, which nothing
-- wrote, is gone. It also adds the failure codes the runner's fetchers report.
--
-- Nothing has written captures or removed_urls yet: `corpus captures backfill
-- --apply` has not run. This file stops with an error, changing nothing, if
-- either has a row; otherwise it drops them, so it runs whether or not 024's
-- tables are there. It needs the documents columns 024 adds, which the
-- backfill writes, and stops if they are missing. A rerun once captures has
-- its new columns keeps every row.
--
-- Locks: the new tables are empty, so their constraints and indexes are made
-- with them, and the foreign keys to documents check no rows. Creating or
-- dropping a foreign key to documents locks documents briefly, so every
-- statement waits at most 5 seconds for a lock. documents itself is not
-- changed.
--
-- Rerun db/worker-roles.sql afterwards: the Worker roles get nothing on the
-- new tables, and it takes back anything default privileges gave them.
--
-- Undo (with captures still empty):
--   DROP VIEW publishable_documents;
--   DROP TABLE captures, removals, source_collections;
--   rerun 024 to restore its tables;
--   DELETE FROM failure_reasons
--     WHERE code IN ('invalid_too_large', 'invalid_inflate_limit', 'checksum_mismatch');

SET lock_timeout = '5s';

BEGIN;

INSERT INTO failure_reasons (code, category, retryable, description) VALUES
  ('invalid_too_large', 'invalid', false, 'File is larger than the source''s download limit'),
  ('invalid_inflate_limit', 'invalid', false, 'File inflates past the decompression limit'),
  ('checksum_mismatch', 'fetch', true, 'File does not match the size or checksum the source published')
ON CONFLICT (code) DO NOTHING;

DO $$
BEGIN
  IF (
    SELECT count(*) FROM pg_attribute
    WHERE attrelid = 'documents'::regclass AND NOT attisdropped
      AND attname IN ('quarantine_reason', 'canonical_id')
  ) < 2 THEN
    RAISE EXCEPTION 'documents has no quarantine_reason or canonical_id; run migration 024 first';
  END IF;
  IF to_regclass('removed_urls') IS NOT NULL THEN
    LOCK TABLE removed_urls IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM removed_urls) THEN
      RAISE EXCEPTION 'removed_urls has rows; migration 025 replaces it only while it is empty';
    END IF;
    DROP TABLE removed_urls;
  END IF;
  IF EXISTS (
    SELECT FROM pg_attribute
    WHERE attrelid = to_regclass('captures') AND attname = 'crawl_id' AND NOT attisdropped
  ) THEN
    LOCK TABLE captures IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM captures) THEN
      RAISE EXCEPTION 'captures has rows; migration 025 replaces it only while it is empty';
    END IF;
    DROP TABLE captures;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS captures (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source TEXT NOT NULL,
    collection TEXT NOT NULL,
    item_key TEXT NOT NULL,
    outcome TEXT NOT NULL,
    failure_reason TEXT CONSTRAINT captures_failure_reason_fkey REFERENCES failure_reasons(code),
    error_detail TEXT,
    document_id TEXT CONSTRAINT captures_document_id_fkey REFERENCES documents(id),
    sha256 TEXT,
    source_url TEXT,
    url_hash BYTEA GENERATED ALWAYS AS (decode(md5(source_url), 'hex')) STORED,
    provenance_url TEXT,
    original_filename TEXT,
    file_size_bytes BIGINT,
    expected JSONB,
    license JSONB,
    publishable BOOLEAN NOT NULL,
    locator JSONB,
    cdx_digest TEXT GENERATED ALWAYS AS (
      CASE WHEN source = 'commoncrawl' THEN locator ->> 'digest' END
    ) STORED,
    captured_at TIMESTAMPTZ,
    first_attempted_at TIMESTAMPTZ,
    last_attempted_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT one_capture_per_document
      UNIQUE NULLS NOT DISTINCT (source, collection, item_key, document_id),
    CONSTRAINT valid_capture_source CHECK (source ~ '^[a-z][a-z0-9-]{0,39}$'),
    CONSTRAINT valid_capture_collection CHECK (collection ~ '^\S{1,200}$'),
    CONSTRAINT valid_capture_item_key CHECK (item_key <> ''),
    CONSTRAINT valid_capture_outcome CHECK (outcome IN (
      'skipped', 'failed', 'interrupted', 'stored', 'duplicate', 'removed'
    )),
    CONSTRAINT failure_has_reason CHECK (
      (outcome IN ('failed', 'interrupted')) = (failure_reason IS NOT NULL)
    ),
    CONSTRAINT stored_has_document CHECK (
      outcome <> 'stored' OR COALESCE(sha256 = document_id, false)
    ),
    CONSTRAINT unsettled_has_no_document CHECK (
      outcome IN ('stored', 'duplicate', 'removed') OR document_id IS NULL
    ),
    CONSTRAINT capture_of_a_stored_id CHECK (document_id ~ '^[0-9a-f]{64}$'),
    CONSTRAINT valid_capture_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT valid_capture_expected CHECK (jsonb_typeof(expected) = 'object'),
    CONSTRAINT valid_capture_license CHECK (jsonb_typeof(license) = 'object'),
    CONSTRAINT valid_capture_locator CHECK (
      locator IS NULL OR COALESCE(
        jsonb_typeof(locator) = 'object' AND jsonb_typeof(locator -> 'v') = 'number', false
      )
    ),
    CONSTRAINT whole_warc_locator CHECK (
      source <> 'commoncrawl' OR locator IS NULL OR COALESCE(
        cdx_digest IS NOT NULL AND jsonb_path_exists(locator, '$ ? (
          @.filename.type() == "string"
          && @.offset.type() == "number" && @.offset == @.offset.floor()
          && @.offset >= 0 && @.offset <= 9007199254740991
          && @.length.type() == "number" && @.length == @.length.floor()
          && @.length >= 0 && @.length <= 9007199254740991
        )'), false
      )
    ),
    CONSTRAINT valid_cdx_digest CHECK (cdx_digest ~ '^[A-Z2-7]{32}$'),
    CONSTRAINT valid_capture_counts CHECK (LEAST(file_size_bytes, attempts) >= 0)
);

CREATE INDEX IF NOT EXISTS idx_captures_url_hash ON captures (url_hash);
CREATE INDEX IF NOT EXISTS idx_captures_document_id
  ON captures USING hash (document_id) WHERE document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_captures_cdx_digest
  ON captures USING hash (cdx_digest) WHERE cdx_digest IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_captures_sha256
  ON captures USING hash (sha256) WHERE sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_captures_source_item ON captures (source, item_key);
CREATE INDEX IF NOT EXISTS idx_captures_interrupted
  ON captures (source, collection) WHERE outcome = 'interrupted';

CREATE TABLE IF NOT EXISTS removals (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    match TEXT NOT NULL,
    source TEXT,
    value TEXT NOT NULL,
    url_hash BYTEA GENERATED ALWAYS AS (
      CASE WHEN match = 'url' THEN decode(md5(value), 'hex') END
    ) STORED,
    reason TEXT NOT NULL,
    removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT one_removal UNIQUE NULLS NOT DISTINCT (match, source, value),
    CONSTRAINT valid_removal_match CHECK (match IN ('content', 'url', 'item')),
    CONSTRAINT item_removal_names_its_source CHECK ((match = 'item') = (source IS NOT NULL)),
    CONSTRAINT content_removal_is_a_sha256 CHECK (match <> 'content' OR value ~ '^[0-9a-f]{64}$'),
    CONSTRAINT short_removal_reason CHECK (char_length(reason) <= 200)
);

CREATE INDEX IF NOT EXISTS idx_removals_url_hash ON removals (url_hash) WHERE url_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS source_collections (
    source TEXT NOT NULL,
    collection TEXT NOT NULL,
    version INTEGER NOT NULL,
    cursor TEXT,
    completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (source, collection),
    CONSTRAINT positive_enumerator_version CHECK (version >= 1),
    CONSTRAINT completed_has_no_cursor CHECK (completed_at IS NULL OR cursor IS NULL)
);

CREATE OR REPLACE VIEW publishable_documents AS
SELECT d.id FROM documents d
WHERE d.status = 'uploaded'
  AND NOT EXISTS (
    SELECT FROM removals r
    WHERE r.match = 'content' AND r.source IS NULL AND r.value IN (d.id, d.served_sha256)
  )
  AND EXISTS (
    SELECT FROM captures c
    WHERE c.document_id = d.id AND c.publishable AND c.outcome IN ('stored', 'duplicate')
      AND NOT EXISTS (
        SELECT FROM removals r
        WHERE (r.match = 'url' AND r.url_hash = c.url_hash AND r.value = c.source_url)
           OR (r.match = 'item' AND r.source = c.source AND r.value = c.item_key)
      )
  );

COMMIT;

RESET lock_timeout;
