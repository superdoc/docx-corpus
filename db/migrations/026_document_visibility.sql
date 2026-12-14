-- Migration 026: a document's visibility
--
-- documents.visibility is 'public' for a stored document every reader may
-- list and serve, and 'private' for one kept only privately, with its files
-- under the private/ prefix in R2, which no Worker or route serves. UPLOADED
-- and CATALOG in packages/shared/src/document-sets.ts and ml/document_sets.py,
-- which every public reader selects through, require 'public'.
--
-- The owner's rule: a document is public when at least one of its captures
-- may be published and was not taken down, which is publishable_documents
-- (migration 025). The column stores that answer so the API reads one column,
-- and these keep it true:
--
--   Every existing row is a Common Crawl document, stored before captures
--   existed. The column defaults to 'public', so those rows, and the rows
--   `corpus scrape` still writes, stay public without a backfill or a
--   rewrite. They have no captures until `corpus captures backfill --apply`
--   writes publishable ones.
--
--   The source store (packages/scraper/src/sources/postgres-capture-store.ts)
--   writes every document it inserts as 'private', with its file under
--   private/. A document whose capture was never recorded, such as after a
--   crash between storing the file and recording the capture, stays private.
--   Only the store's promoteDocument makes a document public, in a
--   transaction that finds it in publishable_documents, after its files are
--   copied to the public keys.
--
--   Inserting a removal makes every public document it covers private in the
--   same statement, unless another capture still lets it be published: the
--   trigger below, which covers every writer of removals. A content removal
--   covers a document with no captures too. Captures that name a document
--   are never updated or deleted, so no other change can end a document's
--   last publishable capture.
--
-- Nothing makes a document public again when a removal is deleted: promote it.
--
-- Locks: the column has a constant default, so adding it rewrites nothing;
-- the check is added NOT VALID and validated after, which reads the table
-- without blocking writes. Every statement waits at most 5 seconds for a
-- lock. The two indexes are built CONCURRENTLY, outside a transaction, so
-- they block no writes; an invalid one left by an interrupted build is
-- dropped and rebuilt. A concurrent build waits for every older transaction
-- in the database, so lock_timeout is reset before them.
--
--   idx_documents_public_catalog  the API's /documents listing and count with
--                                 the new CATALOG; migration 027 drops
--                                 idx_documents_confidence_id, which it
--                                 replaces, once the readers use the new
--                                 CATALOG.
--   idx_documents_private         the private documents, for the promotions
--                                 still to make.
--
-- Rerunning this file is safe.
--
-- Undo (with no private row, after reverting the readers):
--   DROP TRIGGER unpublish_removed_documents ON removals;
--   DROP FUNCTION unpublish_removed_documents();
--   DROP INDEX CONCURRENTLY idx_documents_public_catalog;
--   DROP INDEX CONCURRENTLY idx_documents_private;
--   ALTER TABLE documents DROP COLUMN visibility;

SET lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'documents'::regclass AND conname = 'valid_visibility'
  ) THEN
    ALTER TABLE documents ADD CONSTRAINT valid_visibility
      CHECK (visibility IN ('public', 'private')) NOT VALID;
  END IF;
END
$$;

ALTER TABLE documents VALIDATE CONSTRAINT valid_visibility;

BEGIN;

CREATE OR REPLACE FUNCTION unpublish_removed_documents() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE documents d SET visibility = 'private'
  FROM (
    SELECT d2.id FROM new_removals r JOIN documents d2 ON d2.id = r.value
    WHERE r.match = 'content'
    UNION
    SELECT d2.id FROM new_removals r JOIN documents d2 ON d2.served_sha256 = r.value
    WHERE r.match = 'content'
    UNION
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.url_hash = r.url_hash AND c.source_url = r.value
    WHERE r.match = 'url' AND c.document_id IS NOT NULL
    UNION
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.source = r.source AND c.item_key = r.value
    WHERE r.match = 'item' AND c.document_id IS NOT NULL
  ) covered
  WHERE d.id = covered.id AND d.visibility = 'public'
    AND NOT EXISTS (SELECT FROM publishable_documents p WHERE p.id = d.id);
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER unpublish_removed_documents
  AFTER INSERT ON removals REFERENCING NEW TABLE AS new_removals
  FOR EACH STATEMENT EXECUTE FUNCTION unpublish_removed_documents();

COMMIT;

RESET lock_timeout;

SELECT EXISTS (
  SELECT FROM pg_index
  WHERE indexrelid = to_regclass('idx_documents_public_catalog') AND NOT indisvalid
) AS invalid_catalog \gset
\if :invalid_catalog
DROP INDEX CONCURRENTLY idx_documents_public_catalog;
\endif

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_public_catalog
  ON documents (classification_confidence DESC NULLS LAST, id)
  WHERE status = 'uploaded' AND visibility = 'public' AND document_type IS NOT NULL;

SELECT EXISTS (
  SELECT FROM pg_index
  WHERE indexrelid = to_regclass('idx_documents_private') AND NOT indisvalid
) AS invalid_private \gset
\if :invalid_private
DROP INDEX CONCURRENTLY idx_documents_private;
\endif

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_private
  ON documents (id) WHERE visibility = 'private';
