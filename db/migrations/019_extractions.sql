-- Migration 019: one extractions row per document
--
-- extractions holds each document's latest extraction: the extractor's name
-- and version, such as "docxir/1.0.0", whether it succeeded, its counts and
-- language, docxir's facets and document properties. `corpus extract --reextract
-- <extractor>` selects documents whose row names another extractor or is
-- missing. Facets are NULL where the extractor did not report them, which is
-- different from false.
--
-- documents keeps its extraction columns, which `corpus extract` still writes,
-- so its readers are unchanged.
--
-- The table is new, so this takes only a brief lock on documents for the
-- foreign key. Rerunning this file is safe.

SET lock_timeout = '5s';

BEGIN;

CREATE TABLE IF NOT EXISTS extractions (
    document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    extractor TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    extracted_at TIMESTAMPTZ,
    word_count INTEGER,
    char_count INTEGER,
    table_count INTEGER,
    image_count INTEGER,
    page_count INTEGER,
    section_count INTEGER,
    language TEXT,
    language_confidence REAL,
    has_tracked_changes BOOLEAN,
    has_merged_cells BOOLEAN,
    has_nested_tables BOOLEAN,
    has_content_controls BOOLEAN,
    has_fields BOOLEAN,
    has_text_boxes BOOLEAN,
    has_footnotes BOOLEAN,
    has_comments BOOLEAN,
    has_rtl BOOLEAN,
    has_equations BOOLEAN,
    is_protected BOOLEAN,
    doc_props JSONB,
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

COMMIT;

RESET lock_timeout;
