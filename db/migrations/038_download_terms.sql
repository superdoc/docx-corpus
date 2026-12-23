-- Migration 038: the download terms each key holder accepted
--
-- docxcorp.us/keys asks people to accept the terms at docxcorp.us/terms before
-- they create a key. terms_version is the version they accepted, TERMS_VERSION
-- in packages/shared/src/api-contract.ts, and terms_accepted_at is when they
-- first accepted that version. The files Worker (apps/files) sets both.
--
-- Both are NULL for every account from before this file, and stay NULL until
-- that person accepts. Their existing keys keep working: only creating a key
-- reads these columns.
--
-- Locks: the columns have no default, so adding them rewrites nothing. The
-- check is added NOT VALID and validated after, which reads the table without
-- blocking writes. Every statement waits at most 5 seconds for a lock.
-- Rerunning this file is safe.
--
-- Apply it before deploying the files Worker that reads the columns: until
-- then, that Worker fails every account and key creation request, though
-- downloads keep working. The Worker before it ignores the columns.
-- db/worker-roles.sql needs no rerun: the files role's grants on
-- download_accounts cover the whole table.
--
-- Undo (after reverting that Worker). This deletes the record of who accepted:
--   ALTER TABLE download_accounts DROP CONSTRAINT terms_acceptance_recorded,
--     DROP COLUMN terms_version, DROP COLUMN terms_accepted_at;

SET lock_timeout = '5s';

ALTER TABLE download_accounts
  ADD COLUMN IF NOT EXISTS terms_version TEXT,
  ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMP WITH TIME ZONE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'download_accounts'::regclass AND conname = 'terms_acceptance_recorded'
  ) THEN
    ALTER TABLE download_accounts ADD CONSTRAINT terms_acceptance_recorded CHECK (
      (terms_version IS NULL) = (terms_accepted_at IS NULL)
    ) NOT VALID;
  END IF;
END
$$;

ALTER TABLE download_accounts VALIDATE CONSTRAINT terms_acceptance_recorded;

RESET lock_timeout;
