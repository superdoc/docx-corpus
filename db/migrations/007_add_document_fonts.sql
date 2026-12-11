-- Migration 007: font usage scan results
--
-- One row per uploaded document, written by the font scanner
-- (dev/font-scan-full.ts). Records which fonts a document declares
-- (word/fontTable.xml) and the resolved default body font
-- (Normal style rFonts -> docDefaults -> theme minor latin).
--
-- Reruns of the scanner LEFT JOIN this table to skip already-scanned
-- documents, so the table doubles as the resume checkpoint.

CREATE TABLE IF NOT EXISTS document_fonts (
    document_id VARCHAR(255) PRIMARY KEY,
    primary_font TEXT,                                  -- resolved default body font (NULL if unresolvable)
    theme_minor_font TEXT,                              -- theme1.xml minorFont latin typeface
    theme_major_font TEXT,                              -- theme1.xml majorFont latin typeface
    declared_fonts TEXT[],                              -- deduped w:font names from fontTable.xml
    scan_status TEXT NOT NULL,                          -- ok | truncated | zip_error | missing
    scan_error TEXT,                                    -- detail for non-ok rows
    scanned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ranking and share queries (GROUP BY primary_font).
CREATE INDEX IF NOT EXISTS idx_document_fonts_primary
  ON document_fonts(primary_font) WHERE primary_font IS NOT NULL;

-- "Which documents use font X anywhere" (declared_fonts @> ARRAY['X']).
CREATE INDEX IF NOT EXISTS idx_document_fonts_declared
  ON document_fonts USING GIN (declared_fonts);

-- Outcome filtering: retry candidates, truncation reporting.
CREATE INDEX IF NOT EXISTS idx_document_fonts_status
  ON document_fonts(scan_status);
