-- Migration 033: the sources that may publish each document
--
-- A document is public when one of its captures may be published and was not
-- taken down (migrations 025 and 026). Which source that capture came from is
-- not always the source that first found the document: a file stored privately
-- from PubMed Central can become public when Zenodo supplies the same file
-- under CC-BY-4.0. The API says why each document may be distributed, and its
-- source filter finds a document by any source that may publish it. Working
-- that out from captures for every row on each /documents request takes
-- seconds over a million public documents, so, as with visibility, the
-- database keeps the answer on the document:
--
--   publishing_captures          the captures that may publish their document:
--                                publishable, stored or duplicate, and not
--                                taken down by a URL or item removal. This is
--                                the rule publishable_documents (025) applied
--                                inline; that view now reads it from here.
--   documents.publishing_sources the sorted sources of the document's
--                                publishing captures. A legacy Common Crawl
--                                row, whose crawl_id has no source prefix,
--                                also gets commoncrawl while it has no stored
--                                capture: the capture backfill has not reached
--                                it, and the capture it will record may be
--                                published. A row corpus run wrote never falls
--                                back to its crawl_id source: if a run stops
--                                after inserting the document and before
--                                recording its capture, a rerun records only a
--                                duplicate, and a private source such as pmc
--                                must not appear to publish the document. NULL
--                                until a capture or removal of the document is
--                                written; readers then use the same rule.
--                                Drop both fallbacks, here and in
--                                packages/shared/src/document-source.ts, once
--                                every stored document has its stored capture.
--
-- Triggers keep the column true for every writer: inserting, updating or
-- deleting captures refreshes their documents, and inserting or deleting a URL
-- or item removal refreshes the documents of the captures it covers. A content
-- removal changes no capture, so it changes no document's sources; it makes
-- the document private, which 026 handles. Each refresh locks its documents in
-- id order first, as 026 does, and is named so it runs before 026's triggers.
--
-- Locks: adding a nullable column without a default rewrites nothing.
-- Creating the triggers locks captures and removals against writes briefly;
-- every statement waits at most 5 seconds for a lock. The triggers and the
-- first fill of the column, for the documents that already have captures,
-- commit together, so no capture written meanwhile is missed. That fill takes
-- a row lock on each document it sets: run this with `corpus run`, `corpus
-- scrape` and the capture backfill stopped, or it may wait on them and stop.
-- With the capture backfill done it sets every stored document, which takes
-- minutes.
--
-- Rerunning this file is safe. Rerun db/worker-roles.sql afterwards: the API
-- role reads publishing_captures.
--
-- Undo (after reverting the readers):
--   DROP TRIGGER refresh_inserted_capture_sources ON captures;
--   DROP TRIGGER refresh_updated_capture_sources ON captures;
--   DROP TRIGGER refresh_deleted_capture_sources ON captures;
--   DROP TRIGGER refresh_inserted_removal_sources ON removals;
--   DROP TRIGGER refresh_deleted_removal_sources ON removals;
--   DROP FUNCTION refresh_inserted_capture_sources(), refresh_updated_capture_sources(),
--     refresh_deleted_capture_sources(), refresh_inserted_removal_sources(),
--     refresh_deleted_removal_sources(), refresh_publishing_sources(TEXT[]);
--   restore publishable_documents as in migration 025;
--   DROP VIEW publishing_captures;
--   ALTER TABLE documents DROP COLUMN publishing_sources;

SET lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS publishing_sources TEXT[];

BEGIN;

CREATE OR REPLACE VIEW publishing_captures AS
SELECT c.id, c.source, c.collection, c.item_key, c.document_id, c.provenance_url, c.license,
       c.first_attempted_at
FROM captures c
WHERE c.publishable AND c.outcome IN ('stored', 'duplicate')
  AND NOT EXISTS (
    SELECT FROM removals r
    WHERE r.match = 'url' AND r.url_hash = c.url_hash AND r.value = c.source_url
  )
  AND NOT EXISTS (
    SELECT FROM removals r
    WHERE r.match = 'item' AND r.source = c.source AND r.value = c.item_key
  );

CREATE OR REPLACE VIEW publishable_documents AS
SELECT d.id FROM documents d
WHERE d.status = 'uploaded'
  AND NOT EXISTS (
    SELECT FROM removals r
    WHERE r.match = 'content' AND r.source IS NULL AND r.value IN (d.id, d.served_sha256)
  )
  AND EXISTS (SELECT FROM publishing_captures c WHERE c.document_id = d.id);

CREATE OR REPLACE FUNCTION refresh_publishing_sources(ids TEXT[]) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM FROM documents d JOIN unnest(ids) AS t(id) ON t.id = d.id
  ORDER BY d.id FOR NO KEY UPDATE OF d;
  UPDATE documents d SET publishing_sources = fresh.sources
  FROM (
    SELECT doc.id, ARRAY(
      SELECT c.source FROM publishing_captures c WHERE c.document_id = doc.id
      UNION
      SELECT 'commoncrawl'
      WHERE position('/' in doc.crawl_id) = 0
        AND NOT EXISTS (
          SELECT FROM captures s WHERE s.document_id = doc.id AND s.outcome = 'stored'
        )
      ORDER BY 1
    ) AS sources
    FROM documents doc JOIN (SELECT DISTINCT unnest(ids) AS id) t ON t.id = doc.id
  ) fresh
  WHERE d.id = fresh.id AND d.publishing_sources IS DISTINCT FROM fresh.sources;
END
$$;

CREATE OR REPLACE FUNCTION refresh_inserted_capture_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT DISTINCT document_id FROM new_captures WHERE document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_updated_capture_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT document_id FROM new_captures WHERE document_id IS NOT NULL
    UNION
    SELECT document_id FROM old_captures WHERE document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_deleted_capture_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT DISTINCT document_id FROM old_captures WHERE document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_inserted_removal_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.url_hash = r.url_hash AND c.source_url = r.value
    WHERE r.match = 'url' AND c.document_id IS NOT NULL
    UNION
    SELECT c.document_id FROM new_removals r
    JOIN captures c ON c.source = r.source AND c.item_key = r.value
    WHERE r.match = 'item' AND c.document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION refresh_deleted_removal_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT c.document_id FROM old_removals r
    JOIN captures c ON c.url_hash = r.url_hash AND c.source_url = r.value
    WHERE r.match = 'url' AND c.document_id IS NOT NULL
    UNION
    SELECT c.document_id FROM old_removals r
    JOIN captures c ON c.source = r.source AND c.item_key = r.value
    WHERE r.match = 'item' AND c.document_id IS NOT NULL
  ));
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER refresh_inserted_capture_sources
  AFTER INSERT ON captures REFERENCING NEW TABLE AS new_captures
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_inserted_capture_sources();

CREATE OR REPLACE TRIGGER refresh_updated_capture_sources
  AFTER UPDATE ON captures REFERENCING OLD TABLE AS old_captures NEW TABLE AS new_captures
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_updated_capture_sources();

CREATE OR REPLACE TRIGGER refresh_deleted_capture_sources
  AFTER DELETE ON captures REFERENCING OLD TABLE AS old_captures
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_deleted_capture_sources();

CREATE OR REPLACE TRIGGER refresh_inserted_removal_sources
  AFTER INSERT ON removals REFERENCING NEW TABLE AS new_removals
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_inserted_removal_sources();

CREATE OR REPLACE TRIGGER refresh_deleted_removal_sources
  AFTER DELETE ON removals REFERENCING OLD TABLE AS old_removals
  FOR EACH STATEMENT EXECUTE FUNCTION refresh_deleted_removal_sources();

DO $$
BEGIN
  PERFORM refresh_publishing_sources(ARRAY(
    SELECT DISTINCT document_id FROM captures WHERE document_id IS NOT NULL
  ));
END
$$;

COMMIT;

RESET lock_timeout;
