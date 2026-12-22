-- Migration 039: named sets of documents, and which accounts may use them
--
-- A set is a fixed list of documents picked for one job, such as training the
-- classifier or testing a feature, so the job can be repeated on the same
-- files. The API's /team/sets writes them. Nothing changes a saved set: a
-- different selection gets a new name.
--
-- A takedown keeps the member row, and readers join documents, so the file is
-- no longer handed out while document_sets.size still shows one is missing.
--
-- download_accounts.team lets an account's download keys use the API's /team.
-- Only the owner sets it, by hand.
--
-- Locks: creates tables, and adds a column whose constant default rewrites
-- nothing, waiting at most 5 seconds for its lock. Rerunning this file is safe.
--
-- Undo: DROP TABLE document_set_members, document_sets;
--   ALTER TABLE download_accounts DROP COLUMN team;

SET lock_timeout = '5s';

ALTER TABLE download_accounts ADD COLUMN IF NOT EXISTS team BOOLEAN NOT NULL DEFAULT false;

RESET lock_timeout;

CREATE TABLE IF NOT EXISTS document_sets (
    name TEXT PRIMARY KEY,
    purpose TEXT NOT NULL,
    search TEXT,                                       -- the /team/documents query that picked it; NULL for a list of ids
    size INTEGER NOT NULL,                             -- how many documents it was saved with
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT valid_set_name CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
    CONSTRAINT short_set_purpose CHECK (purpose ~ '\S' AND char_length(purpose) <= 500),
    CONSTRAINT set_has_documents CHECK (size > 0)
);

CREATE TABLE IF NOT EXISTS document_set_members (
    set_name TEXT NOT NULL REFERENCES document_sets(name) ON DELETE CASCADE,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    split TEXT,                                        -- train | test; NULL for a set that is not for training
    PRIMARY KEY (set_name, document_id),
    CONSTRAINT valid_split CHECK (split IN ('train', 'test'))
);
