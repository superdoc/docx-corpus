-- Migration 011: limit document_type and document_topic to the taxonomy
--
-- The allowed values are the IDs in scripts/classification/taxonomy.json;
-- db/taxonomy-constraints.test.ts fails if they differ. A taxonomy change
-- needs a new migration that drops and re-adds both constraints.
--
-- Also drops the status default 'pending', which valid_status rejects.
--
-- The constraints are added NOT VALID under a short lock, then validated in
-- separate statements, which scan the table without blocking reads or writes.
-- If VALIDATE fails, the constraints stay NOT VALID: they check new rows but
-- not existing ones. Fix the rows whose value is outside the taxonomy and run
-- this file again. Rerunning it is safe.

SET lock_timeout = '5s';

BEGIN;
ALTER TABLE documents
  ALTER COLUMN status DROP DEFAULT,
  DROP CONSTRAINT IF EXISTS valid_document_type,
  DROP CONSTRAINT IF EXISTS valid_document_topic,
  ADD CONSTRAINT valid_document_type CHECK (
    document_type IS NULL OR document_type IN (
      'legal', 'forms', 'reports', 'policies', 'educational',
      'correspondence', 'technical', 'administrative', 'creative', 'reference'
    )
  ) NOT VALID,
  ADD CONSTRAINT valid_document_topic CHECK (
    document_topic IS NULL OR document_topic IN (
      'government', 'education', 'healthcare', 'finance', 'legal_judicial',
      'technology', 'environment', 'nonprofit', 'general'
    )
  ) NOT VALID;
COMMIT;

ALTER TABLE documents VALIDATE CONSTRAINT valid_document_type;
ALTER TABLE documents VALIDATE CONSTRAINT valid_document_topic;

RESET lock_timeout;
