-- Migration 037: let the owner set one account's download limit
--
-- The files Worker (apps/files) allows each account a number of downloads over
-- the last 30 UTC days, today included, summed across all its keys, revoked
-- ones too. The default is ACCOUNT_30_DAY_LIMIT in apps/files/wrangler.toml.
-- download_limit overrides it for one account: NULL is the default, a number
-- replaces it, and 0 suspends the account's downloads. Nothing in the Workers
-- writes this column. Set it as the database owner:
--
--   UPDATE download_accounts SET download_limit = 500000 WHERE email = 'person@example.com';
--   UPDATE download_accounts SET download_limit = 0      WHERE email = 'person@example.com';
--   UPDATE download_accounts SET download_limit = NULL   WHERE email = 'person@example.com';
--
-- email is not unique, so check the row count psql prints. A change applies
-- within about a minute. `corpus accounts` lists each account's downloads over
-- the same 30 days.
--
-- Run this before deploying the files Worker that reads the column. Without the
-- column every key lookup fails, and the Worker then treats downloads with a key
-- as anonymous: limited per IP address and not counted for the key. The Worker
-- before it ignores the column. db/worker-roles.sql needs no rerun: the files
-- role's SELECT covers the whole table.
--
-- The column is nullable without a default, so adding it rewrites nothing and
-- holds the lock only briefly. Rerunning this file is safe.

SET lock_timeout = '5s';

ALTER TABLE download_accounts ADD COLUMN IF NOT EXISTS download_limit INTEGER
  CONSTRAINT valid_download_limit CHECK (download_limit >= 0);

RESET lock_timeout;
