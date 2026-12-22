-- The roles the Workers and the site build connect as, and their access. Run it
-- as the database owner after migration 016, and again after a migration that
-- adds a table either role uses:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -v api_role=docx_corpus_api -v files_role=docx_corpus_files \
--     -v team_role=docx_corpus_team \
--     -f db/worker-roles.sql
--
-- All are NOLOGIN group roles, created here if they don't exist. Nothing logs
-- in as them: each has two LOGIN members, <role>_a and <role>_b, that inherit
-- its privileges, so keypin can rotate a password by moving the connection
-- string to the other member. Create the members yourself in SQL, not in the
-- Neon Console or API, with a different random password for each, such as from
-- `openssl rand -hex 32`; a rerun keeps them:
--
--   CREATE ROLE docx_corpus_api_a WITH LOGIN INHERIT IN ROLE docx_corpus_api PASSWORD '...';
--
-- and the same for docx_corpus_api_b and the _a and _b members of the other two.
--
-- api_role is the read-only DATABASE_URL of the docx-corpus-api Worker and of
-- the site build: it reads documents, the publishing captures (migration 033)
-- that give a document's license and provenance, the capture columns that name
-- where a document was first found, and a key's prefix, hash and revocation
-- time to sign manifests, and nothing about accounts. files_role is
-- the docx-corpus-files Worker's FILES_DATABASE_URL: it records accounts and
-- keys, revokes keys and writes download counts, and reads nothing else.
-- team_role is the TEAM_DATABASE_URL behind the docx-corpus-api Worker's /team
-- (migration 039): it also reads extractions, labels and which keys belong to a
-- team account, and adds document sets, which it can't change or delete.
--
-- It first takes back whatever the roles had on every table, such as SELECT
-- from ALTER DEFAULT PRIVILEGES, and whatever PUBLIC had on the download key
-- tables. It fails if either role can log in or a login member doesn't inherit
-- its group's privileges. It also fails if a group or one of its login members
-- can do more than the group's grants below allow. That covers the roles it
-- inherits and the roles it can SET ROLE to without inheriting them, but not a
-- membership granted WITH INHERIT FALSE, SET FALSE: pg_read_all_data,
-- pg_write_all_data, Neon's neon_superuser (which roles made in the Neon
-- Console or API join), a superuser, another group, or PUBLIC. Privileges on
-- tables, columns, sequences and creating tables in schema public are checked.

BEGIN;

SET LOCAL worker_roles.api_role = :'api_role';
SET LOCAL worker_roles.files_role = :'files_role';
SET LOCAL worker_roles.team_role = :'team_role';

DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY[current_setting('worker_roles.api_role'),
                                    current_setting('worker_roles.files_role'),
                                    current_setting('worker_roles.team_role')] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = group_role) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', group_role);
    END IF;
  END LOOP;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"api_role", :"files_role", :"team_role";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM :"api_role", :"files_role", :"team_role";
REVOKE ALL ON download_accounts, download_keys, download_key_usage FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"api_role", :"files_role", :"team_role";

GRANT SELECT ON documents TO :"api_role";
GRANT SELECT (prefix, key_hash, revoked_at) ON download_keys TO :"api_role";
GRANT SELECT (id, source, outcome, document_id, first_attempted_at) ON captures TO :"api_role";
GRANT SELECT ON publishing_captures TO :"api_role";

GRANT SELECT, INSERT, UPDATE ON download_accounts TO :"files_role";
GRANT SELECT, INSERT ON download_keys TO :"files_role";
GRANT UPDATE (last_used_on, revoked_at) ON download_keys TO :"files_role";
GRANT SELECT, INSERT, UPDATE ON download_key_usage TO :"files_role";

GRANT SELECT ON documents, extractions, labels TO :"team_role";
GRANT SELECT (id, source, outcome, document_id, first_attempted_at) ON captures TO :"team_role";
GRANT SELECT (key_hash, prefix, clerk_user_id, revoked_at) ON download_keys TO :"team_role";
GRANT SELECT (clerk_user_id, team) ON download_accounts TO :"team_role";
GRANT SELECT, INSERT ON document_sets, document_set_members TO :"team_role";

DO $$
DECLARE
  group_role text;
  group_oid oid;
  login text;
  via text;
  problem text;
  usable oid[];
  -- Before PostgreSQL 16 every member can SET ROLE, and pg_has_role has no SET.
  set_check text := CASE WHEN current_setting('server_version_num')::int >= 160000
                         THEN 'SET' ELSE 'MEMBER' END;
BEGIN
  FOREACH group_role IN ARRAY ARRAY[current_setting('worker_roles.api_role'),
                                    current_setting('worker_roles.files_role'),
                                    current_setting('worker_roles.team_role')] LOOP
    SELECT oid INTO group_oid FROM pg_roles WHERE rolname = group_role;
    IF (SELECT rolcanlogin FROM pg_roles WHERE oid = group_oid) THEN
      RAISE EXCEPTION 'role % can log in: make it NOLOGIN and connect as its members', group_role;
    END IF;

    -- Admin members, such as the role that created the group, aren't Worker logins.
    FOR login IN
      SELECT group_role
      UNION ALL
      SELECT m.rolname FROM pg_auth_members a
      JOIN pg_roles m ON m.oid = a.member
      WHERE a.roleid = group_oid AND m.rolcanlogin AND NOT a.admin_option
    LOOP
      IF login <> group_role AND NOT pg_has_role(login, group_oid, 'USAGE') THEN
        RAISE EXCEPTION 'login role % is a member of % but does not inherit its privileges',
          login, group_role;
      END IF;

      -- The roles whose privileges login can use: itself, the roles it inherits and the
      -- roles it can SET ROLE to. A membership with neither INHERIT nor SET gives nothing.
      usable := ARRAY(SELECT r.oid FROM pg_roles r
                      WHERE pg_has_role(login, r.oid, 'USAGE')
                         OR pg_has_role(login, r.oid, set_check));

      SELECT r.rolname INTO via FROM pg_roles r
      WHERE r.oid = ANY (usable)
        AND (r.rolsuper OR r.rolname IN ('pg_read_all_data', 'pg_write_all_data', 'neon_superuser'))
      ORDER BY r.rolname LIMIT 1;
      IF via IS NOT NULL THEN
        RAISE EXCEPTION 'role % is or belongs to %, which can read or write every table',
          login, via;
      END IF;

      SELECT r.rolname INTO via FROM pg_roles r
      WHERE r.oid = ANY (usable) AND has_schema_privilege(r.oid, 'public', 'CREATE')
      ORDER BY r.rolname LIMIT 1;
      IF via IS NOT NULL THEN
        RAISE EXCEPTION 'role % can create tables in schema public through %', login, via;
      END IF;

      WITH granted AS (
        SELECT c.oid AS rel, 0 AS attnum, e.privilege_type AS priv
        FROM pg_class c, aclexplode(c.relacl) e
        WHERE e.grantee = group_oid
        UNION ALL
        SELECT a.attrelid, a.attnum, e.privilege_type
        FROM pg_attribute a, aclexplode(a.attacl) e
        WHERE e.grantee = group_oid
      ),
      -- A role that inherits fewer roles is nearer to where a privilege comes from.
      roles AS (
        SELECT r.oid, r.rolname,
               (SELECT count(*) FROM pg_roles o WHERE pg_has_role(r.oid, o.oid, 'USAGE')) AS depth
        FROM pg_roles r WHERE r.oid = ANY (usable)
      ),
      rels AS (
        SELECT c.oid, c.relname, c.relkind FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
          AND NOT EXISTS (SELECT FROM pg_depend d
                          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                            AND d.deptype = 'e')
      ),
      reachable AS (
        SELECT r.rolname AS via_role, r.depth, c.oid AS rel, c.relname, a.attnum, a.attname::text,
               p.priv
        FROM roles r CROSS JOIN rels c
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p(priv)
        WHERE c.relkind <> 'S' AND has_column_privilege(r.oid, c.oid, a.attnum, p.priv)
        UNION ALL
        SELECT r.rolname, r.depth, c.oid, c.relname, 0, NULL, p.priv
        FROM roles r CROSS JOIN rels c
        CROSS JOIN unnest(ARRAY['DELETE', 'TRUNCATE', 'TRIGGER']) AS p(priv)
        WHERE c.relkind <> 'S' AND has_table_privilege(r.oid, c.oid, p.priv)
        UNION ALL
        SELECT r.rolname, r.depth, c.oid, c.relname, 0, NULL, p.priv
        FROM roles r CROSS JOIN rels c
        CROSS JOIN unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS p(priv)
        WHERE c.relkind = 'S' AND has_sequence_privilege(r.oid, c.oid, p.priv)
      )
      SELECT format('role %s can %s %s through %s, but %s is not granted that',
                    login, x.priv, concat_ws('.', x.relname, x.attname),
                    CASE WHEN x.via_role = login THEN 'its own grants or PUBLIC'
                         ELSE 'role ' || x.via_role END,
                    group_role)
      INTO problem
      FROM reachable x
      WHERE NOT EXISTS (SELECT FROM granted g
                        WHERE g.rel = x.rel AND g.priv = x.priv AND g.attnum IN (0, x.attnum))
      ORDER BY x.relname, x.attnum, x.priv, x.depth, x.via_role LIMIT 1;
      IF problem IS NOT NULL THEN
        RAISE EXCEPTION '%', problem;
      END IF;
    END LOOP;
  END LOOP;
END
$$;

COMMIT;
