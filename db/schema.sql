-- Schema for docx-corpus document tracking.
--
-- This is the production schema. A new database needs only this file, then
-- `corpus db migrate --baseline` with the newest file in db/migrations/ to
-- record them all as run: 010, 014 and 015 read document_corrections, which
-- 021_d drops. An existing one runs the files in db/migrations/ it has not run
-- yet, in order, with `corpus db migrate`; db/src/schema.test.ts checks that this
-- file already contains what each does.

-- Why a capture failed, one row per code in FAILURE_REASONS of
-- packages/shared/src/failure-reasons.ts (migrations 023, 025, 028 and 030).
CREATE TABLE IF NOT EXISTS failure_reasons (
    code TEXT PRIMARY KEY,
    category TEXT NOT NULL,                            -- fetch | invalid | infra | legacy
    retryable BOOLEAN NOT NULL,                        -- false for content that is not a docx, and for a refusal no retry can pass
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
  ('legacy_unclassified_invalid', 'legacy', false, 'A failure message no other code matches, on content known to be invalid'),
  ('invalid_too_large', 'invalid', false, 'File is larger than the source''s download limit'),
  ('invalid_inflate_limit', 'invalid', false, 'File inflates past the decompression limit'),
  ('checksum_mismatch', 'fetch', true, 'File does not match the size or checksum the source published'),
  ('access_guestbook_required', 'fetch', false, 'The source requires a guestbook response before download, which the corpus does not submit'),
  ('warc_forbidden_again', 'fetch', false, 'Common Crawl refused the WARC read through cc-fetch after an earlier 403 in the same crawl'),
  ('warc_not_found_again', 'fetch', false, 'The WARC file or byte range was missing through cc-fetch after an earlier 404 or 416 in the same crawl')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,                               -- SHA-256 of the file as scraped; dup-/failed-/removed- prefixed for rows without stored content
    source_url TEXT NOT NULL,
    crawl_id TEXT NOT NULL,
    original_filename TEXT,
    file_size_bytes INTEGER,
    status TEXT NOT NULL,
    error_message TEXT,
    is_valid_docx BOOLEAN,
    discovered_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    downloaded_at TIMESTAMP WITH TIME ZONE,
    uploaded_at TIMESTAMP WITH TIME ZONE,

    -- Extraction
    extracted_at TIMESTAMP WITH TIME ZONE,
    word_count INTEGER,
    char_count INTEGER,
    table_count INTEGER,
    image_count INTEGER,
    extraction_error TEXT,
    language VARCHAR(10),
    language_confidence REAL,

    -- Classification
    document_type VARCHAR(50),
    document_topic VARCHAR(50),
    classification_confidence REAL,
    classification_model VARCHAR(100),

    -- Takedown (corpus takedown); the reason says why, never who asked
    removed_at TIMESTAMP WITH TIME ZONE,
    removal_reason TEXT,

    classified_at TIMESTAMP WITH TIME ZONE,            -- set by ml/classify.py; NULL for rows labeled before migration 013
    extractor TEXT,                                    -- name/version that wrote extracted/{id}.txt; NULL for rows Docling extracted before migration 017
    served_sha256 TEXT,                                -- SHA-256 of the bytes documents/{id}.docx serves: id, or the corrected bytes' hash (migration 021_a); NULL without a stored file
    quarantine_reason TEXT                             -- why a stored file left the catalog (migration 024)
      CONSTRAINT documents_quarantine_reason_fkey REFERENCES failure_reasons(code),
    canonical_id TEXT                                  -- a retired copy's kept document (migration 024)
      CONSTRAINT documents_canonical_id_fkey REFERENCES documents(id),
    visibility TEXT NOT NULL DEFAULT 'public',         -- private: kept only under R2's private/ prefix, listed and served nowhere (migration 026)
    publishing_sources TEXT[],                         -- sources of the publishing captures, plus commoncrawl for a legacy Common Crawl row until its stored capture is recorded; NULL until a capture is (migration 033)
    extracted_text_sha256 TEXT,                        -- SHA-256 of the last successful extraction's text, the only text extracted/{id}.txt may serve; NULL before migration 034
    extracted_json_sha256 TEXT,                        -- SHA-256 of that extraction's JSON, the only JSON extracted/{id}.json may serve (migration 034)
    repair TEXT,                                       -- how corpus scrape repaired the bytes it fetched before storing or matching them (migration 035): trimmed_appended_bytes or padded_end_record; NULL when stored as fetched
    repair_bytes INTEGER,                              -- bytes the repair cut after the zip archive, or added to complete its end record
    fetched_sha256 TEXT,                               -- SHA-256 of the bytes as fetched, before the repair

    -- retired: a copy of the bytes canonical_id serves, out of the catalog (migrations 024, 032); quarantined replaces failed once the scraper writes it
    CONSTRAINT valid_status CHECK (
      status IN ('uploaded', 'failed', 'duplicate', 'removed', 'quarantined', 'retired')
    ),
    CONSTRAINT quarantine_recorded CHECK (status <> 'quarantined' OR quarantine_reason IS NOT NULL),
    CONSTRAINT retirement_recorded CHECK (status <> 'retired' OR canonical_id IS NOT NULL),
    CONSTRAINT canonical_is_another_document CHECK (canonical_id <> id),
    CONSTRAINT valid_visibility CHECK (visibility IN ('public', 'private')),
    CONSTRAINT valid_repair CHECK (repair IN ('trimmed_appended_bytes', 'padded_end_record')),
    CONSTRAINT valid_fetched_sha256 CHECK (fetched_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT document_repair_recorded CHECK (
      (repair IS NULL) = (repair_bytes IS NULL) AND (repair IS NULL) = (fetched_sha256 IS NULL)
      AND COALESCE(repair_bytes > 0 AND (repair <> 'padded_end_record' OR repair_bytes <= 2), true)
    ),
    CONSTRAINT removal_recorded CHECK (
      status <> 'removed' OR (removed_at IS NOT NULL AND removal_reason IS NOT NULL)
    ),
    CONSTRAINT short_removal_reason CHECK (char_length(removal_reason) <= 200),
    CONSTRAINT valid_served_sha256 CHECK (served_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT served_sha256_recorded CHECK (served_sha256 IS NOT NULL OR id !~ '^[0-9a-f]{64}$'),
    CONSTRAINT extracted_or_failed CHECK (extracted_at IS NULL OR extraction_error IS NULL),
    CONSTRAINT valid_extracted_files CHECK (
      (extracted_text_sha256 IS NULL) = (extracted_json_sha256 IS NULL)
      AND (extracted_text_sha256 IS NULL OR extracted_at IS NOT NULL)
      AND extracted_text_sha256 ~ '^[0-9a-f]{64}$'
      AND extracted_json_sha256 ~ '^[0-9a-f]{64}$'
    ),
    -- The IDs in ml/taxonomy.json (see migration 011).
    CONSTRAINT valid_document_type CHECK (
      document_type IS NULL OR document_type IN (
        'legal', 'forms', 'reports', 'policies', 'educational',
        'correspondence', 'technical', 'administrative', 'creative', 'reference'
      )
    ),
    CONSTRAINT valid_document_topic CHECK (
      document_topic IS NULL OR document_topic IN (
        'government', 'education', 'healthcare', 'finance', 'legal_judicial',
        'technology', 'environment', 'nonprofit', 'general'
      )
    )
);

CREATE INDEX IF NOT EXISTS idx_status ON documents(status);
CREATE INDEX IF NOT EXISTS idx_crawl ON documents(crawl_id);
CREATE INDEX IF NOT EXISTS idx_url ON documents(source_url);

-- Covering indexes for the scraper's URL loading (index-only scans)
CREATE INDEX IF NOT EXISTS idx_documents_status_url ON documents(status, source_url);
CREATE INDEX IF NOT EXISTS idx_documents_crawl_url ON documents(crawl_id, source_url);

CREATE INDEX IF NOT EXISTS idx_documents_extracted ON documents(extracted_at) WHERE extracted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_language ON documents(language) WHERE language IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_topic ON documents(document_topic) WHERE document_topic IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_type_topic ON documents(document_type, document_topic) WHERE document_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_served_sha256 ON documents(served_sha256) WHERE served_sha256 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_canonical_id ON documents(canonical_id) WHERE canonical_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_private ON documents(id) WHERE visibility = 'private';

-- What each source's capture of an item came to (migration 025): one row per
-- source, collection, item and stored document, and at most one row without a
-- document per item. For Common Crawl the collection is the crawl ID and the
-- item key md5(source_url) in hex. The runner's PostgresCaptureStore writes
-- it, and `corpus captures backfill` fills it from documents.
CREATE TABLE IF NOT EXISTS captures (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source TEXT NOT NULL,                              -- a SOURCE_IDS id of packages/scraper/src/sources/types.ts
    collection TEXT NOT NULL,                          -- for Common Crawl, the crawl ID
    item_key TEXT NOT NULL,                            -- the adapter's key for the item within its source
    outcome TEXT NOT NULL,                             -- CAPTURE_OUTCOMES; settled: stored, duplicate, removed
    failure_reason TEXT CONSTRAINT captures_failure_reason_fkey REFERENCES failure_reasons(code),
    error_detail TEXT,                                 -- the failure's message, the removal's reason, or a legacy message naming a document that is gone
    document_id TEXT CONSTRAINT captures_document_id_fkey REFERENCES documents(id),
    sha256 TEXT,                                       -- SHA-256 of the bytes kept, when known: as fetched, or after the repair
    source_url TEXT,                                   -- where the bytes were fetched from
    url_hash BYTEA GENERATED ALWAYS AS (decode(md5(source_url), 'hex')) STORED,
    provenance_url TEXT,                               -- the page that describes the item, when the source has one
    original_filename TEXT,
    file_size_bytes BIGINT,
    expected JSONB,                                    -- the size and checksum the source published
    license JSONB,                                     -- the license the source declared: id, url, attribution
    publishable BOOLEAN NOT NULL,                      -- whether the adapter lets this capture's file be published
    locator JSONB,                                     -- how to fetch the item again; NULL for captures backfilled from documents
    cdx_digest TEXT GENERATED ALWAYS AS (
      CASE WHEN source = 'commoncrawl' THEN locator ->> 'digest' END
    ) STORED,
    captured_at TIMESTAMPTZ,                           -- when the source captured the item, such as Common Crawl's capture time
    first_attempted_at TIMESTAMPTZ,
    last_attempted_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,               -- 0 for skipped, which is never fetched
    repair TEXT,                                       -- how the bytes fetched were repaired before storing or matching them (migration 035): trimmed_appended_bytes or padded_end_record; NULL when stored as fetched
    repair_bytes BIGINT,                               -- bytes the repair cut after the zip archive, or added to complete its end record
    fetched_sha256 TEXT,                               -- SHA-256 of the bytes as fetched, before the repair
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
    CONSTRAINT valid_capture_counts CHECK (LEAST(file_size_bytes, attempts) >= 0),
    CONSTRAINT valid_capture_repair CHECK (repair IN ('trimmed_appended_bytes', 'padded_end_record')),
    CONSTRAINT valid_capture_fetched_sha256 CHECK (fetched_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT capture_repair_recorded CHECK (
      (repair IS NULL) = (repair_bytes IS NULL) AND (repair IS NULL) = (fetched_sha256 IS NULL)
      AND COALESCE(repair_bytes > 0 AND (repair <> 'padded_end_record' OR repair_bytes <= 2), true)
    )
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

-- Every takedown, which later runs refuse (migration 025): of content by its
-- SHA-256, of a URL in any source, or of one source's item.
CREATE TABLE IF NOT EXISTS removals (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    match TEXT NOT NULL,                               -- content | url | item
    source TEXT,                                       -- the item's source; NULL for content and URLs
    value TEXT NOT NULL,                               -- the SHA-256, the URL or the item key
    url_hash BYTEA GENERATED ALWAYS AS (
      CASE WHEN match = 'url' THEN decode(md5(value), 'hex') END
    ) STORED,
    reason TEXT NOT NULL,                              -- as documents.removal_reason: why, never who asked
    removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT one_removal UNIQUE NULLS NOT DISTINCT (match, source, value),
    CONSTRAINT valid_removal_match CHECK (match IN ('content', 'url', 'item')),
    CONSTRAINT item_removal_names_its_source CHECK ((match = 'item') = (source IS NOT NULL)),
    CONSTRAINT content_removal_is_a_sha256 CHECK (match <> 'content' OR value ~ '^[0-9a-f]{64}$'),
    CONSTRAINT short_removal_reason CHECK (char_length(reason) <= 200)
);

CREATE INDEX IF NOT EXISTS idx_removals_url_hash ON removals (url_hash) WHERE url_hash IS NOT NULL;

-- Where each source's collection stands (migration 025): the enumerator
-- version that walked it, the cursor to resume from, and when it completed.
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

-- The captures that may publish their document (migration 033): publishable,
-- stored or duplicate, and not taken down by a URL or item removal.
CREATE OR REPLACE VIEW publishing_captures AS
SELECT c.id, c.source, c.collection, c.item_key, c.document_id, c.provenance_url, c.license,
       c.first_attempted_at
FROM captures c
WHERE c.publishable AND c.outcome IN ('stored', 'duplicate')
  AND NOT EXISTS (
    SELECT FROM removals r
    WHERE r.match = 'url' AND r.url_hash = c.url_hash AND r.value = c.source_url
  )
  AND NOT EXISTS (
    SELECT FROM removals r
    WHERE r.match = 'item' AND r.source = c.source AND r.value = c.item_key
  );

-- The uploaded documents that may be published (migration 025): at least one
-- publishing capture, and none of the content taken down. documents.visibility
-- keeps its answer for the readers (migration 026). A document without
-- captures, as every one is until the backfill runs, is not in it.
CREATE OR REPLACE VIEW publishable_documents AS
SELECT d.id FROM documents d
WHERE d.status = 'uploaded'
  AND NOT EXISTS (
    SELECT FROM removals r
    WHERE r.match = 'content' AND r.source IS NULL AND r.value IN (d.id, d.served_sha256)
  )
  AND EXISTS (SELECT FROM publishing_captures c WHERE c.document_id = d.id);

-- Inserting a removal, or a capture a removal already covers, makes private
-- every public document it covers that is no longer publishable (migration
-- 026). A URL or item removal covers only a document with a stored capture,
-- so a row whose own capture is not recorded yet stays public when another
-- source's copy of it is removed.
CREATE OR REPLACE FUNCTION unpublish_documents(ids TEXT[]) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE documents d SET visibility = 'private'
  WHERE d.id = ANY (ids) AND d.visibility = 'public'
    AND NOT EXISTS (SELECT FROM publishable_documents p WHERE p.id = d.id)
    AND (
      EXISTS (
        SELECT FROM removals r
        WHERE r.match = 'content' AND r.source IS NULL AND r.value IN (d.id, d.served_sha256)
      )
      OR (
        EXISTS (SELECT FROM captures s WHERE s.document_id = d.id AND s.outcome = 'stored')
        AND EXISTS (
          SELECT FROM captures c JOIN removals r
            ON (r.match = 'url' AND r.url_hash = c.url_hash AND r.value = c.source_url)
            OR (r.match = 'item' AND r.source = c.source AND r.value = c.item_key)
          WHERE c.document_id = d.id
        )
      )
    );
END
$$;

CREATE OR REPLACE FUNCTION unpublish_removed_documents() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  covered TEXT[] := ARRAY(
    SELECT d.id FROM new_removals r JOIN documents d ON d.id = r.value
    WHERE r.match = 'content'
    UNION
    SELECT d.id FROM new_removals r JOIN documents d ON d.served_sha256 = r.value
    WHERE r.match = 'content'
    UNION
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.url_hash = r.url_hash AND c.source_url = r.value
    WHERE r.match = 'url' AND c.document_id IS NOT NULL
    UNION
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.source = r.source AND c.item_key = r.value
    WHERE r.match = 'item' AND c.document_id IS NOT NULL
  );
BEGIN
  PERFORM FROM documents WHERE id = ANY (covered) ORDER BY id FOR NO KEY UPDATE;
  PERFORM unpublish_documents(covered);
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION unpublish_removed_captures() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM unpublish_documents(ARRAY(
    SELECT DISTINCT document_id FROM new_captures WHERE document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER unpublish_removed_documents
  AFTER INSERT ON removals REFERENCING NEW TABLE AS new_removals
  FOR EACH STATEMENT EXECUTE FUNCTION unpublish_removed_documents();

CREATE OR REPLACE TRIGGER unpublish_removed_captures
  AFTER INSERT ON captures REFERENCING NEW TABLE AS new_captures
  FOR EACH STATEMENT EXECUTE FUNCTION unpublish_removed_captures();

CREATE OR REPLACE TRIGGER unpublish_updated_captures
  AFTER UPDATE ON captures REFERENCING NEW TABLE AS new_captures
  FOR EACH STATEMENT EXECUTE FUNCTION unpublish_removed_captures();

-- Writing captures, or URL and item removals, sets publishing_sources on the
-- documents they cover (migration 033).
CREATE OR REPLACE FUNCTION refresh_publishing_sources(ids TEXT[]) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM FROM documents d JOIN unnest(ids) AS t(id) ON t.id = d.id
  ORDER BY d.id FOR NO KEY UPDATE OF d;
  UPDATE documents d SET publishing_sources = fresh.sources
  FROM (
    SELECT doc.id, ARRAY(
      SELECT c.source FROM publishing_captures c WHERE c.document_id = doc.id
      UNION
      SELECT 'commoncrawl'
      WHERE position('/' in doc.crawl_id) = 0
        AND NOT EXISTS (
          SELECT FROM captures s WHERE s.document_id = doc.id AND s.outcome = 'stored'
        )
      ORDER BY 1
    ) AS sources
    FROM documents doc JOIN (SELECT DISTINCT unnest(ids) AS id) t ON t.id = doc.id
  ) fresh
  WHERE d.id = fresh.id AND d.publishing_sources IS DISTINCT FROM fresh.sources;
END
$$;

CREATE OR REPLACE FUNCTION refresh_inserted_capture_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT DISTINCT document_id FROM new_captures WHERE document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_updated_capture_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT document_id FROM new_captures WHERE document_id IS NOT NULL
    UNION
    SELECT document_id FROM old_captures WHERE document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_deleted_capture_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT DISTINCT document_id FROM old_captures WHERE document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_inserted_removal_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.url_hash = r.url_hash AND c.source_url = r.value
    WHERE r.match = 'url' AND c.document_id IS NOT NULL
    UNION
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.source = r.source AND c.item_key = r.value
    WHERE r.match = 'item' AND c.document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_deleted_removal_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT c.document_id FROM old_removals r
    JOIN captures c ON c.url_hash = r.url_hash AND c.source_url = r.value
    WHERE r.match = 'url' AND c.document_id IS NOT NULL
    UNION
    SELECT c.document_id FROM old_removals r
    JOIN captures c ON c.source = r.source AND c.item_key = r.value
    WHERE r.match = 'item' AND c.document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER refresh_inserted_capture_sources
  AFTER INSERT ON captures REFERENCING NEW TABLE AS new_captures
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_inserted_capture_sources();

CREATE OR REPLACE TRIGGER refresh_updated_capture_sources
  AFTER UPDATE ON captures REFERENCING OLD TABLE AS old_captures NEW TABLE AS new_captures
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_updated_capture_sources();

CREATE OR REPLACE TRIGGER refresh_deleted_capture_sources
  AFTER DELETE ON captures REFERENCING OLD TABLE AS old_captures
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_deleted_capture_sources();

CREATE OR REPLACE TRIGGER refresh_inserted_removal_sources
  AFTER INSERT ON removals REFERENCING NEW TABLE AS new_removals
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_inserted_removal_sources();

CREATE OR REPLACE TRIGGER refresh_deleted_removal_sources
  AFTER DELETE ON removals REFERENCING OLD TABLE AS old_removals
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_deleted_removal_sources();

-- Each uploaded document's latest extraction, written by `corpus extract`, which
-- also copies the counts, language and extractor to documents. Facets are NULL
-- where the extractor did not report them, which is different from false.
CREATE TABLE IF NOT EXISTS extractions (
    document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    extractor TEXT NOT NULL,                           -- name/version, such as docxir/1.0.0; legacy:<extractor> when backfilled
    status TEXT NOT NULL,                              -- ok | error
    error TEXT,
    extracted_at TIMESTAMPTZ,                          -- NULL only for backfilled errors, whose time was not kept
    word_count INTEGER,
    char_count INTEGER,
    table_count INTEGER,
    image_count INTEGER,
    page_count INTEGER,                                -- as saved in docProps/app.xml, not laid out
    section_count INTEGER,
    language TEXT,                                     -- NULL when too little text to tell
    language_confidence REAL,
    has_tracked_changes BOOLEAN,                       -- inserted, deleted or moved content
    has_merged_cells BOOLEAN,
    has_nested_tables BOOLEAN,
    has_content_controls BOOLEAN,
    has_fields BOOLEAN,
    has_text_boxes BOOLEAN,
    has_footnotes BOOLEAN,                             -- footnotes or endnotes
    has_comments BOOLEAN,
    has_rtl BOOLEAN,                                   -- right-to-left paragraphs
    has_equations BOOLEAN,
    is_protected BOOLEAN,                              -- editing restrictions enforced
    doc_props JSONB,                                   -- title, application, template when present
    CONSTRAINT valid_extraction_status CHECK (status IN ('ok', 'error')),
    CONSTRAINT extraction_outcome CHECK (
      (status = 'ok' AND error IS NULL AND extracted_at IS NOT NULL AND word_count IS NOT NULL)
      OR (status = 'error' AND error IS NOT NULL AND num_nonnulls(
        word_count, char_count, table_count, image_count, page_count, section_count,
        language, language_confidence,
        has_tracked_changes, has_merged_cells, has_nested_tables, has_content_controls,
        has_fields, has_text_boxes, has_footnotes, has_comments, has_rtl, has_equations,
        is_protected, doc_props
      ) = 0)
    ),
    CONSTRAINT valid_extractor CHECK (char_length(extractor) <= 100),
    CONSTRAINT valid_extraction_counts CHECK (
      LEAST(word_count, char_count, table_count, image_count, page_count, section_count) >= 0
    ),
    CONSTRAINT valid_extraction_language CHECK (
      char_length(language) <= 10 AND language_confidence BETWEEN 0 AND 1
    ),
    CONSTRAINT valid_doc_props CHECK (jsonb_typeof(doc_props) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_extractions_extractor_document_id
  ON extractions(extractor, document_id) WHERE status = 'error';

-- The API's /documents listing and the site's sample documents (migration 026)
CREATE INDEX IF NOT EXISTS idx_documents_public_catalog
  ON documents(classification_confidence DESC NULLS LAST, id)
  WHERE status = 'uploaded' AND visibility = 'public' AND document_type IS NOT NULL;

-- Vacuum and analyze after 2% and 1% of rows change, not 20% and 10% (migration 018)
ALTER TABLE documents SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.01);

-- Font usage scan results: one row per uploaded document, with the fonts
-- declared in word/fontTable.xml and the resolved default body font. Doubles
-- as the scanner's resume checkpoint.
CREATE TABLE IF NOT EXISTS document_fonts (
    document_id VARCHAR(255) PRIMARY KEY,
    primary_font TEXT,
    theme_minor_font TEXT,
    theme_major_font TEXT,
    declared_fonts TEXT[],
    scan_status TEXT NOT NULL,                         -- ok | truncated | zip_error | missing
    scan_error TEXT,
    scanned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_fonts_primary
  ON document_fonts(primary_font) WHERE primary_font IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_document_fonts_declared
  ON document_fonts USING GIN (declared_fonts);
CREATE INDEX IF NOT EXISTS idx_document_fonts_status
  ON document_fonts(scan_status);

-- Every label any labeler produced, one row per document per labeling, never
-- updated, and deleted only with its document. documents' label columns keep
-- holding each document's current label; ml/classify.py writes both in one
-- transaction. The codes are those of the taxonomy file whose version is
-- taxonomy_version.
CREATE TABLE IF NOT EXISTS labels (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    labeler TEXT NOT NULL,                             -- model id, as in documents.classification_model
    taxonomy_version TEXT NOT NULL,                    -- "version" of the taxonomy file, such as 2.0.0
    type TEXT,                                         -- NULL when the labeler did not label this axis
    type_secondary TEXT,
    type_confidence REAL,
    topic TEXT,
    topic_secondary TEXT,
    topic_confidence REAL,
    issuer TEXT,
    issuer_secondary TEXT,
    issuer_confidence REAL,
    is_template BOOLEAN,
    confidence REAL,                                   -- as documents.classification_confidence: the lowest axis confidence
    rationale TEXT,
    input_view TEXT,                                   -- what the labeler saw, such as first_2000_chars
    config JSONB,                                      -- what else shaped the label, such as a prompt hash
    labeled_at TIMESTAMPTZ DEFAULT NOW(),              -- NULL when unknown: labels from before migration 013
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT has_a_label CHECK (
      type IS NOT NULL OR topic IS NOT NULL OR issuer IS NOT NULL OR is_template IS NOT NULL
    ),
    CONSTRAINT valid_confidences CHECK (
      type_confidence BETWEEN 0 AND 1 AND topic_confidence BETWEEN 0 AND 1
      AND issuer_confidence BETWEEN 0 AND 1 AND confidence BETWEEN 0 AND 1
    ),
    CONSTRAINT secondary_after_primary CHECK (
      (type_secondary IS NULL OR (type IS NOT NULL AND type_secondary <> type))
      AND (topic_secondary IS NULL OR (topic IS NOT NULL AND topic_secondary <> topic))
      AND (issuer_secondary IS NULL OR (issuer IS NOT NULL AND issuer_secondary <> issuer))
    ),
    CONSTRAINT confidence_of_a_label CHECK (
      (type_confidence IS NULL OR type IS NOT NULL)
      AND (topic_confidence IS NULL OR topic IS NOT NULL)
      AND (issuer_confidence IS NULL OR issuer IS NOT NULL)
    ),
    CONSTRAINT named_labeler CHECK (labeler ~ '\S' AND taxonomy_version ~ '\S')
);

CREATE INDEX IF NOT EXISTS idx_labels_document_id ON labels(document_id);

CREATE OR REPLACE FUNCTION reject_label_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND (
    pg_trigger_depth() > 1
    OR EXISTS (SELECT 1 FROM documents d WHERE d.id = OLD.document_id AND d.status = 'removed')
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'labels are append-only: insert a new label instead of changing label %', OLD.id;
END;
$$;

CREATE OR REPLACE TRIGGER labels_append_only
BEFORE UPDATE OR DELETE ON labels
FOR EACH ROW EXECUTE FUNCTION reject_label_change();

-- Fixed, named lists of documents, each picked for one job (migration 039). The
-- API's /team/sets writes them, and nothing changes a saved one. A takedown keeps
-- the member row; readers join documents, so the file is no longer handed out.
CREATE TABLE IF NOT EXISTS document_sets (
    name TEXT PRIMARY KEY,
    purpose TEXT NOT NULL,
    search TEXT,                                       -- the /team/documents query that picked it; NULL for a list of ids
    size INTEGER NOT NULL,                             -- how many documents it was saved with
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT valid_set_name CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
    CONSTRAINT short_set_purpose CHECK (purpose ~ '\S' AND char_length(purpose) <= 500),
    CONSTRAINT set_has_documents CHECK (size > 0)
);

CREATE TABLE IF NOT EXISTS document_set_members (
    set_name TEXT NOT NULL REFERENCES document_sets(name) ON DELETE CASCADE,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    split TEXT,                                        -- train | test; NULL for a set that is not for training
    PRIMARY KEY (set_name, document_id),
    CONSTRAINT valid_split CHECK (split IN ('train', 'test'))
);

-- One row per file in db/migrations/ that `corpus db migrate` ran or recorded
-- with --baseline, with the SHA-256 of the file it ran.
CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Free download keys (docxcorp.us/keys). The files Worker (apps/files) writes
-- these as the files role in db/worker-roles.sql; the API reads only
-- download_keys' prefix, key_hash and revoked_at to sign manifests.
CREATE TABLE IF NOT EXISTS download_accounts (
    clerk_user_id TEXT PRIMARY KEY,
    email TEXT NOT NULL,                               -- from Clerk, not from the form
    name TEXT,
    company TEXT,
    building TEXT NOT NULL,                            -- "What are you building?"
    building_note TEXT,
    contact_opt_in_at TIMESTAMP WITH TIME ZONE,        -- when they agreed SuperDoc may contact them; NULL if not
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    download_limit INTEGER                             -- downloads allowed over 30 days, set only by the owner; NULL for the files Worker's default, 0 to suspend (migration 037)
      CONSTRAINT valid_download_limit CHECK (download_limit >= 0),
    terms_version TEXT,                                -- the download terms they accepted; NULL if none
    terms_accepted_at TIMESTAMP WITH TIME ZONE,        -- when they first accepted that version
    team BOOLEAN NOT NULL DEFAULT false,               -- set only by the owner: its keys may use the API's /team (migration 039)
    CONSTRAINT valid_building CHECK (building IN (
      'editor_or_renderer', 'document_ai_or_agent', 'research_or_ml', 'internal_tooling', 'other'
    )),
    CONSTRAINT short_account_fields CHECK (
      char_length(email) <= 320 AND char_length(name) <= 200
      AND char_length(company) <= 200 AND char_length(building_note) <= 500
    ),
    CONSTRAINT terms_acceptance_recorded CHECK (
      (terms_version IS NULL) = (terms_accepted_at IS NULL)
    )
);

CREATE TABLE IF NOT EXISTS download_keys (
    prefix TEXT PRIMARY KEY,                           -- shown as dxc_<prefix>; the kid in signed URLs
    key_hash TEXT NOT NULL UNIQUE,                     -- SHA-256 of the whole key; the key itself is never stored
    clerk_user_id TEXT NOT NULL REFERENCES download_accounts(clerk_user_id),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    last_used_on DATE,
    revoked_at TIMESTAMP WITH TIME ZONE,
    CONSTRAINT valid_prefix CHECK (prefix ~ '^[0-9a-f]{12}$'),
    CONSTRAINT valid_key_hash CHECK (key_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS idx_download_keys_user ON download_keys(clerk_user_id);

-- Downloads per key per UTC day, written in batches by the files Worker.
CREATE TABLE IF NOT EXISTS download_key_usage (
    key_prefix TEXT NOT NULL REFERENCES download_keys(prefix),
    day DATE NOT NULL,
    downloads INTEGER NOT NULL CHECK (downloads >= 0),
    PRIMARY KEY (key_prefix, day)
);
