-- Migration 041: tell an interrupted capture its source no longer lists apart
-- from one still to retry
--
-- A collection completes once nothing in it is interrupted, and only an item
-- the source lists is fetched again. An interrupted item the source had since
-- dropped could therefore never settle: every run walked the whole listing,
-- found the collection incomplete, and started over.
--
-- corpus run now sets unlisted on a collection's interrupted captures when it
-- starts a listing from the beginning, and clears it on each one it fetches
-- again. What is still set once the listing ends was not in it, and no longer
-- keeps the collection open. Such a capture stays interrupted, so a later
-- listing that has the item again fetches it. `corpus status --sources` counts
-- them and, with --json, names them.
--
-- Run this before deploying the corpus run that needs it, which refuses to
-- start without the column. An older one ignores it. Rerunning it is safe.

SET lock_timeout = '5s';

ALTER TABLE captures ADD COLUMN IF NOT EXISTS unlisted BOOLEAN NOT NULL DEFAULT false;

RESET lock_timeout;
