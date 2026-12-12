-- The roles the Workers and the site build connect as, and their access. Run it
-- as the database owner after migration 016, and again after a migration that
-- adds a table either role uses:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -v api_role=docx_corpus_api -v files_role=docx_corpus_files \
--     -f db/worker-roles.sql
--
-- Both are NOLOGIN group roles, created here if they don't exist. Nothing logs
-- in as them: each has two LOGIN members, <role>_a and <role>_b, that inherit
-- its privileges, so keypin can rotate a password by moving the connection
-- string to the other member. Create the members yourself (README, "Database
-- roles"); a rerun keeps them.
--
-- api_role is the read-only DATABASE_URL of the docx-corpus-api Worker and of
-- the site build: it reads documents, the served columns of
-- document_corrections, and a key's prefix, hash and revocation time to sign
-- manifests, and nothing about accounts. files_role is the docx-corpus-files
-- Worker's FILES_DATABASE_URL: it records accounts and keys, revokes keys and
-- writes download counts, and reads nothing else.
--
-- It first takes back whatever the roles had on every table, such as SELECT
-- from ALTER DEFAULT PRIVILEGES, and whatever PUBLIC had on the download key
-- tables. It fails if either role can log in, if a login member doesn't inherit
-- its group's privileges, or if api_role or one of its login members can write
-- a table or a column of one, create a table, or read emails through a role it
-- belongs to (pg_read_all_data, a read-only group, or Neon's neon_superuser,
-- which roles made in the Neon Console or API join).

BEGIN;

SET LOCAL worker_roles.api_role = :'api_role';
SET LOCAL worker_roles.files_role = :'files_role';

DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY[current_setting('worker_roles.api_role'),
                                    current_setting('worker_roles.files_role')] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = group_role) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', group_role);
    END IF;
  END LOOP;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"api_role", :"files_role";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM :"api_role", :"files_role";
REVOKE ALL ON download_accounts, download_keys, download_key_usage FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"api_role", :"files_role";

GRANT SELECT ON documents TO :"api_role";
GRANT SELECT (raw_id, corrected_id, status, served_at) ON document_corrections TO :"api_role";
GRANT SELECT (prefix, key_hash, revoked_at) ON download_keys TO :"api_role";

GRANT SELECT, INSERT, UPDATE ON download_accounts TO :"files_role";
GRANT SELECT, INSERT ON download_keys TO :"files_role";
GRANT UPDATE (last_used_on, revoked_at) ON download_keys TO :"files_role";
GRANT SELECT, INSERT, UPDATE ON download_key_usage TO :"files_role";

DO $$
DECLARE
  api_role text := current_setting('worker_roles.api_role');
  files_role text := current_setting('worker_roles.files_role');
  group_role text;
  member text;
  reader text;
  writable text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY[api_role, files_role] LOOP
    IF (SELECT rolcanlogin FROM pg_roles WHERE rolname = group_role) THEN
      RAISE EXCEPTION 'role % can log in: make it NOLOGIN and connect as its members', group_role;
    END IF;
    -- Admin members, such as the role that created the group, aren't Worker logins.
    FOR member IN
      SELECT m.rolname FROM pg_auth_members a
      JOIN pg_roles g ON g.oid = a.roleid
      JOIN pg_roles m ON m.oid = a.member
      WHERE g.rolname = group_role AND m.rolcanlogin AND NOT a.admin_option
    LOOP
      IF NOT pg_has_role(member, group_role, 'USAGE') THEN
        RAISE EXCEPTION 'login role % is a member of % but does not inherit its privileges',
          member, group_role;
      END IF;
    END LOOP;
  END LOOP;

  -- The Workers connect as api_role's login members, which may belong to other roles too.
  FOR reader IN
    SELECT api_role
    UNION ALL
    SELECT m.rolname FROM pg_auth_members a
    JOIN pg_roles g ON g.oid = a.roleid
    JOIN pg_roles m ON m.oid = a.member
    WHERE g.rolname = api_role AND m.rolcanlogin AND NOT a.admin_option
  LOOP
    SELECT c.relname INTO writable
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND (has_table_privilege(reader, c.oid, 'DELETE, TRUNCATE')
           OR has_any_column_privilege(reader, c.oid, 'INSERT, UPDATE'))
    ORDER BY c.relname LIMIT 1;
    IF writable IS NOT NULL THEN
      RAISE EXCEPTION 'role % can still write % through another role or PUBLIC', reader, writable;
    END IF;
    IF has_schema_privilege(reader, 'public', 'CREATE') THEN
      RAISE EXCEPTION 'role % can create tables in schema public through another role or PUBLIC',
        reader;
    END IF;
    IF has_column_privilege(reader, 'download_accounts', 'email', 'SELECT') THEN
      RAISE EXCEPTION 'role % can still read download_accounts.email through another role',
        reader;
    END IF;
  END LOOP;
END
$$;

COMMIT;
