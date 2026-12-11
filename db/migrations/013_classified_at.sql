-- Migration 013: record when the classifier labeled each document
--
-- ml/classify.py sets classified_at to NOW() on every row it labels, so a run's
-- rows can be told apart from earlier ones. Rows labeled before this migration
-- keep NULL: when they were labeled was never recorded.
--
-- The column is nullable without a default, so adding it rewrites nothing and
-- holds the lock only briefly. Rerunning this file is safe.

SET lock_timeout = '5s';

ALTER TABLE documents ADD COLUMN IF NOT EXISTS classified_at TIMESTAMP WITH TIME ZONE;

RESET lock_timeout;
