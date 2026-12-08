-- Schema for docx-corpus document tracking

CREATE TABLE IF NOT EXISTS documents (
    id VARCHAR(255) PRIMARY KEY,
    source_url TEXT NOT NULL,
    crawl_id VARCHAR(100) NOT NULL,
    original_filename TEXT,
    file_size_bytes BIGINT,
    status VARCHAR(50) NOT NULL,
    error_message TEXT,
    is_valid_docx BOOLEAN,
    discovered_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    downloaded_at TIMESTAMP WITH TIME ZONE,
    uploaded_at TIMESTAMP WITH TIME ZONE,

    -- Extraction metadata
    extracted_at TIMESTAMP WITH TIME ZONE,
    word_count INTEGER,
    char_count INTEGER,
    table_count INTEGER,
    image_count INTEGER,
    language VARCHAR(10),
    language_confidence REAL,
    extraction_error TEXT,

    -- Classification data (type/topic from LLM pipeline)
    document_type VARCHAR(50),
    document_topic VARCHAR(50),
    classification_confidence REAL,
    classification_model VARCHAR(50),

    CONSTRAINT valid_status CHECK (status IN ('uploaded', 'failed', 'duplicate')),
    -- The IDs in scripts/classification/taxonomy.json (see migration 011).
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

-- Index for common queries
CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_crawl_id ON documents(crawl_id);
CREATE INDEX IF NOT EXISTS idx_documents_source_url ON documents(source_url);

-- Covering indexes for scraper URL loading (index-only scans)
CREATE INDEX IF NOT EXISTS idx_documents_status_url ON documents(status, source_url);
CREATE INDEX IF NOT EXISTS idx_documents_crawl_url ON documents(crawl_id, source_url);

-- Indexes for extraction/classification queries
CREATE INDEX IF NOT EXISTS idx_documents_extracted ON documents(extracted_at) WHERE extracted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_language ON documents(language) WHERE language IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(document_type) WHERE document_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_topic ON documents(document_topic) WHERE document_topic IS NOT NULL;

-- Tracking table for republished/corrected R2 objects (see migration 006).
-- Records the result of inspecting each documents/{raw_id}.docx for the
-- pre-477d1b9 WARC trailing-bytes bug and (when republished) the new
-- documents/{corrected_id}.docx key.
CREATE TABLE IF NOT EXISTS document_corrections (
    raw_id TEXT PRIMARY KEY,
    corrected_id TEXT,
    status TEXT NOT NULL,                              -- corrected | already_clean | skipped | error
    reason TEXT,
    raw_file_size_bytes BIGINT,
    corrected_file_size_bytes BIGINT,
    correction_type TEXT NOT NULL DEFAULT 'warc_trailing_crlf',
    inspected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    corrected_at TIMESTAMPTZ,
    served_at TIMESTAMPTZ                              -- raw key overwritten in place with corrected bytes (migration 008)
);

CREATE INDEX IF NOT EXISTS idx_document_corrections_status
  ON document_corrections(status);
CREATE INDEX IF NOT EXISTS idx_document_corrections_corrected_id
  ON document_corrections(corrected_id);
-- Resume checkpoint for the in-place serve sweep (serve_corrected_inplace.py).
CREATE INDEX IF NOT EXISTS idx_document_corrections_unserved
  ON document_corrections(raw_id)
  WHERE status = 'corrected' AND served_at IS NULL;

-- Font usage scan results (see migration 007). One row per uploaded
-- document: fonts declared in word/fontTable.xml plus the resolved
-- default body font. Doubles as the scanner's resume checkpoint.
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
