-- Compare the plans that idx_documents_doc_type serves with the plans the
-- database picks without it, before migration 018_redundant_type_index.sql
-- drops it. It changes nothing: it runs in a READ ONLY transaction that it
-- rolls back. Each EXPLAIN ANALYZE runs its query, so the script takes about
-- as long as those queries, a few seconds.
--
--   psql "$DATABASE_URL" -X -f db/explain-index-drops.sql > index-drops.txt
--
-- Without the hypopg extension, version 1.4 or later, it shows only the
-- current plans and the index usage counts, as it does once the index is
-- gone. With it, it also hides idx_documents_doc_type from the planner for
-- this session only and shows the plans the planner picks instead. hypopg
-- hides indexes only from EXPLAIN without ANALYZE, so those plans show
-- estimated costs, not timings. Installing hypopg (CREATE EXTENSION hypopg)
-- is a separate, optional step.
--
-- Drop it if, with it hidden, every query uses idx_documents_type_topic in
-- the same way, at about the same estimated total cost as with it.

\set ON_ERROR_STOP 1
\pset pager off

BEGIN READ ONLY;
SET LOCAL statement_timeout = '5min';

\echo '== Index usage since statistics were last reset'
SELECT s.indexrelname AS index, s.idx_scan AS scans,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, d.stats_reset
FROM pg_stat_user_indexes s
JOIN pg_stat_database d ON d.datname = current_database()
WHERE s.relname = 'documents'
  AND s.indexrelname IN ('idx_documents_doc_type', 'idx_documents_type_topic')
ORDER BY s.indexrelname;

\set type_count 'SELECT COUNT(*)::int FROM documents WHERE status = ''uploaded'' AND document_type IS NOT NULL AND document_type = ''legal'''
\set type_topic_facet 'SELECT document_topic, COUNT(*)::int FROM documents WHERE status = ''uploaded'' AND document_type IS NOT NULL AND document_type = ''legal'' AND document_topic IS NOT NULL GROUP BY document_topic'
\set type_lang_facet 'SELECT COALESCE(NULLIF(language, ''unknown''), ''unknown''), COUNT(*)::int FROM documents WHERE status = ''uploaded'' AND document_type IS NOT NULL AND document_type = ''legal'' GROUP BY 1 ORDER BY 2 DESC LIMIT 20'
\set type_lang_page 'SELECT id, COALESCE((SELECT c.corrected_id FROM document_corrections c WHERE c.raw_id = documents.id AND c.status = ''corrected'' AND c.served_at IS NOT NULL), documents.id) AS sha256, original_filename AS filename, document_type, document_topic, language, word_count, classification_confidence FROM documents WHERE status = ''uploaded'' AND document_type IS NOT NULL AND document_type = ''creative'' AND language = ''pl'' ORDER BY classification_confidence DESC NULLS LAST, id LIMIT 25 OFFSET 2500'
\set type_manifest 'SELECT id FROM documents WHERE status = ''uploaded'' AND document_type IS NOT NULL AND document_type = ''legal'' AND id > '''' ORDER BY id LIMIT 50000'
\set site_languages 'SELECT COUNT(DISTINCT language)::int FROM documents WHERE status = ''uploaded'' AND document_type = ''legal'' AND language IS NOT NULL'

\echo '== Plans with every index'
\echo '-- API /documents?type=legal: count, topic facet, language facet'
EXPLAIN (ANALYZE, BUFFERS) :type_count;
EXPLAIN (ANALYZE, BUFFERS) :type_topic_facet;
EXPLAIN (ANALYZE, BUFFERS) :type_lang_facet;
\echo '-- API /documents?type=creative&lang=pl, page 101'
EXPLAIN (ANALYZE, BUFFERS) :type_lang_page;
\echo '-- API manifest?type=legal, first page'
EXPLAIN (ANALYZE, BUFFERS) :type_manifest;
\echo '-- Site: languages of a type'
EXPLAIN (ANALYZE, BUFFERS) :site_languages;

SELECT to_regclass('idx_documents_doc_type') IS NULL AS index_gone,
       to_regprocedure('hypopg_hide_index(oid)') IS NULL AS no_hypopg \gset
\if :index_gone
  \echo '== idx_documents_doc_type does not exist, so there is nothing to compare.'
\elif :no_hypopg
  \echo '== hypopg 1.4 or later is not installed, so the plans without idx_documents_doc_type are not shown.'
\else
  SELECT hypopg_hide_index('idx_documents_doc_type'::regclass) AS hid_idx_documents_doc_type;

  \echo '== Estimated plans with idx_documents_doc_type hidden'
  \echo '-- API /documents?type=legal: count, topic facet, language facet'
  EXPLAIN :type_count;
  EXPLAIN :type_topic_facet;
  EXPLAIN :type_lang_facet;
  \echo '-- API /documents?type=creative&lang=pl, page 101'
  EXPLAIN :type_lang_page;
  \echo '-- API manifest?type=legal, first page'
  EXPLAIN :type_manifest;
  \echo '-- Site: languages of a type'
  EXPLAIN :site_languages;

  SELECT hypopg_unhide_all_indexes() AS unhid;
\endif

ROLLBACK;
