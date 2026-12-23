-- Migration 034: the extracted files each document's extraction committed
--
-- extracted/{id}.txt and extracted/{id}.json are public only as copies of the
-- files the database recorded. Before this, `corpus extract` overwrote
-- private/extracted/{id}.txt and .json before it recorded the extraction, and
-- `corpus publish --repair` and promotions copied whichever private file was
-- newer, so a run that failed between its writes and its record could publish
-- a text and a JSON from different extractions, or from one the database
-- never recorded.
--
-- extracted_text_sha256 and extracted_json_sha256 are the SHA-256 of the text
-- and the JSON of the document's last successful extraction. recordExtraction
-- (packages/shared/src/db.ts) writes them in the transaction that records the
-- extraction. The extractor writes the files first under keys that embed the
-- hashes, private/extracted/{id}/{sha256}.txt and .json (keptExtractionKeys in
-- packages/shared/src/storage/keys.ts), which no run overwrites with other
-- bytes, and every publication copies only the pair these columns name.
--
-- Rows extracted before this have both NULL: no stored file can be checked
-- against them, so the repair leaves their public files as they are and
-- publishes nothing from their private copies, and a promotion publishes only
-- the DOCX. Extracting the document again records its hashes:
-- `corpus extract --unrecorded` does so for every private one, and
-- `corpus publish --repair` prints a `corpus extract --ids` command for each
-- public one left with no text or JSON.
--
-- Locks: the columns have no default, so adding them rewrites nothing. The
-- check is added NOT VALID and validated after, which reads the table without
-- blocking writes. Every statement waits at most 5 seconds for a lock.
-- Rerunning this file is safe.
--
-- Undo (after reverting the extractor, the repair and the promotions):
--   ALTER TABLE documents DROP CONSTRAINT valid_extracted_files,
--     DROP COLUMN extracted_text_sha256, DROP COLUMN extracted_json_sha256;

SET lock_timeout = '5s';

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS extracted_text_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS extracted_json_sha256 TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'valid_extracted_files'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT valid_extracted_files CHECK (
      (extracted_text_sha256 IS NULL) = (extracted_json_sha256 IS NULL)
      AND (extracted_text_sha256 IS NULL OR extracted_at IS NOT NULL)
      AND extracted_text_sha256 ~ '^[0-9a-f]{64}$'
      AND extracted_json_sha256 ~ '^[0-9a-f]{64}$'
    ) NOT VALID;
  END IF;
END
$$;

ALTER TABLE documents VALIDATE CONSTRAINT valid_extracted_files;

RESET lock_timeout;
