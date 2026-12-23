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
--   inserts every document as 'private'. A document whose capture was never
--   recorded, such as after a crash between storing the file and recording
--   the capture, stays private. The store makes a document public in the
--   transaction that records a publishable stored capture of it, whose file
--   the runner saved under the public keys, or with promoteDocument once the
--   runner has copied a private document's files to the public keys. Both
--   check publishable_documents in that transaction.
--
--   Inserting a removal makes every public document it covers private in the
--   same statement, unless another capture still lets it be published: the
--   triggers below, which cover every writer of removals. They also run when
--   a capture is recorded after a removal that covers it, as the capture
--   backfill does for a URL an earlier batch removed, so the outcome does not
--   depend on which came first. A content removal covers a document with no
--   captures too. A URL or item removal covers only a document with a stored
--   capture: an existing row whose own capture is not recorded yet stays
--   public when another source's copy of the same file is removed, and
--   `corpus takedown` still hides it by its status.
--
--   Updating captures, as the capture backfill's upsert does, runs the same
--   check as inserting them. The removal trigger locks the documents it
--   covers before it decides, so a promotion in flight commits first and is
--   undone, or waits and then finds the document unpublishable. A capture
--   and a removal of its item or URL written at the same moment by two
--   transactions can miss each other; `corpus takedown` and the capture
--   backfill already require scrapes to be stopped while they run.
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
--                                 the new CATALOG. It replaces
--                                 idx_documents_confidence_id, which the
--                                 deployed readers need until they run the
--                                 new CATALOG; a later migration drops it.
--   idx_documents_private         the private documents, for the promotions
--                                 still to make.
--
-- Rerunning this file is safe.
--
-- Undo (with no private row, after reverting the readers):
--   DROP TRIGGER unpublish_removed_documents ON removals;
--   DROP TRIGGER unpublish_removed_captures ON captures;
--   DROP TRIGGER unpublish_updated_captures ON captures;
--   DROP FUNCTION unpublish_removed_documents(), unpublish_removed_captures(),
--     unpublish_documents(TEXT[]);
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
