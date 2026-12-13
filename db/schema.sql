-- Schema for docx-corpus document tracking.
--
-- This is the production schema. A new database needs only this file. An
-- existing one runs the files in db/migrations/ it has not run yet, in order,
-- with `corpus db migrate`; db/schema.test.ts checks that this file already
-- contains what each does.

CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,                               -- SHA-256 of the file as scraped; dup-/failed-/removed- prefixed for rows without stored content
    source_url TEXT NOT NULL,
    crawl_id TEXT NOT NULL,
    original_filename TEXT,
    file_size_bytes INTEGER,
    status TEXT,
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

    CONSTRAINT valid_status CHECK (status IN ('uploaded', 'failed', 'duplicate', 'removed')),
    CONSTRAINT removal_recorded CHECK (
      status <> 'removed' OR (removed_at IS NOT NULL AND removal_reason IS NOT NULL)
    ),
    CONSTRAINT short_removal_reason CHECK (char_length(removal_reason) <= 200),
    CONSTRAINT valid_served_sha256 CHECK (served_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT served_sha256_recorded CHECK (served_sha256 IS NOT NULL OR id !~ '^[0-9a-f]{64}$'),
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
CREATE INDEX IF NOT EXISTS idx_documents_doc_type ON documents(document_type) WHERE document_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_topic ON documents(document_topic) WHERE document_topic IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_type_topic ON documents(document_type, document_topic) WHERE document_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_served_sha256 ON documents(served_sha256) WHERE served_sha256 IS NOT NULL;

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

-- One row per inspected documents/{raw_id}.docx for the pre-477d1b9 WARC
-- trailing-bytes bug. The corrected bytes were stored at
-- documents/{corrected_id}.docx and then copied over documents/{raw_id}.docx,
-- recording served_at.
CREATE TABLE IF NOT EXISTS document_corrections (
    raw_id TEXT PRIMARY KEY,
    corrected_id TEXT,                                 -- SHA-256 of the corrected bytes
    status TEXT NOT NULL,                              -- corrected | already_clean | skipped | error
    reason TEXT,
    raw_file_size_bytes BIGINT,
    corrected_file_size_bytes BIGINT,
    correction_type TEXT NOT NULL DEFAULT 'warc_trailing_crlf',
    inspected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    corrected_at TIMESTAMPTZ,
    served_at TIMESTAMPTZ                              -- when documents/{raw_id}.docx started serving the corrected bytes
);

CREATE INDEX IF NOT EXISTS idx_document_corrections_status
  ON document_corrections(status);
CREATE INDEX IF NOT EXISTS idx_document_corrections_corrected_id
  ON document_corrections(corrected_id);
CREATE INDEX IF NOT EXISTS idx_document_corrections_unserved
  ON document_corrections(raw_id)
  WHERE status = 'corrected' AND served_at IS NULL;

-- Keep the published raw ID and retire the separate clean copy only when
-- that leaves a classified document in the catalog if there was one before.
CREATE OR REPLACE FUNCTION reconcile_corrected_copy(copy_id text)
RETURNS void LANGUAGE sql STRICT AS $$
  UPDATE documents AS copy
  SET status = 'duplicate', error_message = 'duplicate content of ' || kept.raw_id
  FROM (
    SELECT c.raw_id, raw.document_type
    FROM document_corrections c
    JOIN documents raw ON raw.id = c.raw_id AND raw.status = 'uploaded'
    WHERE c.corrected_id = copy_id AND c.status = 'corrected' AND c.served_at IS NOT NULL
    ORDER BY c.raw_id
    LIMIT 1
  ) AS kept
  WHERE copy.id = copy_id AND copy.id <> kept.raw_id
    AND copy.status = 'uploaded'
    AND (kept.document_type IS NOT NULL OR copy.document_type IS NULL);
$$;

CREATE OR REPLACE FUNCTION check_corrected_copy()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'document_corrections' THEN
    -- Keep the correction set stable while classifiers discover and lock
    -- their rows. Classifiers share this lock with one another.
    PERFORM pg_advisory_xact_lock(hashtextextended('docx-corpus:serving', 0));
    -- Take both rows in the same order as a classification batch.
    PERFORM 1 FROM documents WHERE id IN (NEW.raw_id, NEW.corrected_id)
    ORDER BY id FOR NO KEY UPDATE;
    -- An uncommitted insert has no visible row to lock. Share a per-ID
    -- lock with the insert so the second writer sees the first commit.
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.corrected_id, 15));
    PERFORM reconcile_corrected_copy(NEW.corrected_id);
  ELSE
    IF TG_OP = 'INSERT' THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.id, 15));
    END IF;
    PERFORM reconcile_corrected_copy(NEW.id);
    PERFORM reconcile_corrected_copy(corrected_id)
    FROM document_corrections
    WHERE raw_id = NEW.id AND status = 'corrected' AND served_at IS NOT NULL;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER reconcile_after_serving
AFTER INSERT OR UPDATE OF served_at, status, corrected_id ON document_corrections
FOR EACH ROW WHEN (NEW.status = 'corrected' AND NEW.served_at IS NOT NULL)
EXECUTE FUNCTION check_corrected_copy();

CREATE OR REPLACE TRIGGER reconcile_after_classification
AFTER INSERT OR UPDATE OF status, document_type ON documents
FOR EACH ROW WHEN (NEW.status = 'uploaded')
EXECUTE FUNCTION check_corrected_copy();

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
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'labels are append-only: insert a new label instead of changing label %', OLD.id;
END;
$$;

CREATE OR REPLACE TRIGGER labels_append_only
BEFORE UPDATE OR DELETE ON labels
FOR EACH ROW EXECUTE FUNCTION reject_label_change();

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
    CONSTRAINT valid_building CHECK (building IN (
      'editor_or_renderer', 'document_ai_or_agent', 'research_or_ml', 'internal_tooling', 'other'
    )),
    CONSTRAINT short_account_fields CHECK (
      char_length(email) <= 320 AND char_length(name) <= 200
      AND char_length(company) <= 200 AND char_length(building_note) <= 500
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
