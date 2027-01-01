-- Migration 040: remember which public documents still owe their public file
--
-- A source run makes a document public in the database, then copies its file to
-- the public key. A run that stopped between the two left a public document
-- whose URL answered 404 until someone ran `corpus publish --repair`, because
-- the next run skips an item that is already stored.
--
-- corpus run now adds a row here in the transaction that makes the document
-- public, and deletes it once the public file is confirmed. Each run first
-- publishes what an earlier run of the same source left. The source is the one
-- that was running, whose lock keeps a second run from working on its rows.
--
-- Run this before deploying the corpus run that needs it, which refuses to
-- start without the table. An older one ignores it. Rerunning it is safe.
--
-- It does not list what earlier runs left behind. Preview that with
-- `corpus publish --repair`, and copy it with --apply.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS pending_publications (
    source TEXT NOT NULL,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (source, document_id)
);
CREATE INDEX IF NOT EXISTS idx_pending_publications_document_id
  ON pending_publications (document_id);

RESET lock_timeout;
