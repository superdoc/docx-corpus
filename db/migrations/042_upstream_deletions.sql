-- Migration 042: list stored items whose source has since deleted them
--
-- Zenodo publishes the records it deleted, and PubMed Central's inventories
-- show the article versions it dropped. Nothing compared either with what was
-- already stored, so nobody was told that a source had deleted a file we hold.
--
-- corpus run now compares them each time it walks one of those sources, and
-- keeps the matches here for a person to review. It never withdraws a file.
-- `corpus status --sources` counts the matches not taken down and, with
-- --json, names them. `corpus takedown --item <source>:<item key>` removes one.
--
-- Run this before deploying the corpus run that needs it, which refuses to
-- start without the table. An older one ignores it. Rerunning it is safe.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS upstream_deletions (
    source TEXT NOT NULL,
    item_key TEXT NOT NULL,
    reason TEXT NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (source, item_key)
);

RESET lock_timeout;
