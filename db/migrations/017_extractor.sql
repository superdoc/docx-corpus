-- Migration 017: record which extractor wrote each document's text
--
-- `corpus extract` sets extractor to the extractor's name and version, such as
-- "docxir/1.0.0", whenever it writes extracted/{id}.txt and .json. Rows
-- extracted before this migration keep NULL: Docling extracted them.
--
-- The column is nullable without a default, so adding it rewrites nothing and
-- holds the lock only briefly. Rerunning this file is safe.

SET lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS extractor TEXT;

RESET lock_timeout;
