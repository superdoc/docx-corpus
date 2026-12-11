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

    CONSTRAINT valid_status CHECK (status IN ('uploaded', 'failed', 'duplicate', 'removed')),
    CONSTRAINT removal_recorded CHECK (
      status <> 'removed' OR (removed_at IS NOT NULL AND removal_reason IS NOT NULL)
    ),
    CONSTRAINT short_removal_reason CHECK (char_length(removal_reason) <= 200),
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

-- One row per file in db/migrations/ that `corpus db migrate` ran or recorded
-- with --baseline, with the SHA-256 of the file it ran.
CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
