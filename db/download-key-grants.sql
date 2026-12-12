-- Access to the download key tables (migration 016) for the two Workers' roles.
-- Run it as the database owner after migration 016, naming the roles:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -v files_role=docx_corpus_files -v api_role=<the API's read-only role> \
--     -f db/download-key-grants.sql
--
-- It creates no roles. files_role is the docx-corpus-files Worker's
-- FILES_DATABASE_URL: it records accounts and keys, revokes keys and writes
-- download counts, and reads nothing else. api_role is the docx-corpus-api
-- Worker's read-only DATABASE_URL: it may read a key's prefix, hash and
-- revocation time to sign manifests, and nothing about accounts.

GRANT SELECT, INSERT, UPDATE ON download_accounts TO :"files_role";
GRANT SELECT, INSERT ON download_keys TO :"files_role";
GRANT UPDATE (last_used_on, revoked_at) ON download_keys TO :"files_role";
GRANT SELECT, INSERT, UPDATE ON download_key_usage TO :"files_role";

GRANT SELECT (prefix, key_hash, revoked_at) ON download_keys TO :"api_role";
