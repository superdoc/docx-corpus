-- Migration 018 (second file): drop idx_documents_doc_type
--
-- idx_documents_doc_type is (document_type) WHERE document_type IS NOT NULL,
-- a prefix of idx_documents_type_topic (document_type, document_topic) with
-- the same predicate and about the same size. On a synthetic copy of
-- production's shape, every API, site and manifest query that used it got
-- the same plan shape from idx_documents_type_topic and read the same number
-- of buffers. db/explain-index-drops.sql compares the plans on a live
-- database without changing it; run it before this file.
--
-- It sorts after 018_hygiene.sql, so `corpus db migrate` runs it second.
-- DROP INDEX CONCURRENTLY waits for transactions that may be using the index
-- but blocks only other DDL and vacuum meanwhile, so it may wait longer than
-- other statements. Rerunning this file is safe.
--
-- Undo:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_doc_type
--     ON documents(document_type) WHERE document_type IS NOT NULL;

SET lock_timeout = '15min';

DROP INDEX CONCURRENTLY IF EXISTS idx_documents_doc_type;

RESET lock_timeout;
