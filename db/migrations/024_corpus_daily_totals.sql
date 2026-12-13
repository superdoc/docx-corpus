-- Migration 024: record the corpus size once a day
--
-- One row per UTC day holding the number of uploaded documents, the total the
-- homepage and /stats show. Growth over the last 7 days is then the difference
-- of two rows, which stays correct when documents are relabeled, re-uploaded or
-- removed. Per-document timestamps can't give that: classified_at is NULL on
-- rows labeled before migration 013 and is rewritten on every relabel.
--
-- The owner role writes a day's row, replacing it if the day is recorded again:
--   INSERT INTO corpus_daily_totals (day, uploaded_documents)
--   VALUES ((NOW() AT TIME ZONE 'UTC')::date, <count>)
--   ON CONFLICT (day) DO UPDATE
--     SET uploaded_documents = EXCLUDED.uploaded_documents, recorded_at = NOW();
-- The API role only reads it; run db/worker-roles.sql again after this file.
--
-- Creating an empty table locks nothing else. Rerunning this file is safe.
--
-- Undo:
--   DROP TABLE corpus_daily_totals;

CREATE TABLE IF NOT EXISTS corpus_daily_totals (
    day DATE PRIMARY KEY,
    uploaded_documents INTEGER NOT NULL CHECK (uploaded_documents >= 0),
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
