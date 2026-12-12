-- Migration 016: free download keys
--
-- People who download files in bulk sign in at docxcorp.us/keys and get a key.
-- download_accounts holds what they told us, download_keys holds each key's
-- SHA-256 (never the key) and download_key_usage holds each key's downloads per
-- UTC day, which the files Worker (apps/files) writes in batches.
--
-- The tables are new, so this takes no lock on existing ones. Rerunning it is
-- safe. Grant the Workers' roles access with db/download-key-grants.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS download_accounts (
    clerk_user_id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT,
    company TEXT,
    building TEXT NOT NULL,
    building_note TEXT,
    contact_opt_in_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    CONSTRAINT valid_building CHECK (building IN (
      'editor_or_renderer', 'document_ai_or_agent', 'research_or_ml', 'internal_tooling', 'other'
    )),
    CONSTRAINT short_account_fields CHECK (
      char_length(email) <= 320 AND char_length(name) <= 200
      AND char_length(company) <= 200 AND char_length(building_note) <= 500
    )
);

CREATE TABLE IF NOT EXISTS download_keys (
    prefix TEXT PRIMARY KEY,
    key_hash TEXT NOT NULL UNIQUE,
    clerk_user_id TEXT NOT NULL REFERENCES download_accounts(clerk_user_id),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    last_used_on DATE,
    revoked_at TIMESTAMP WITH TIME ZONE,
    CONSTRAINT valid_prefix CHECK (prefix ~ '^[0-9a-f]{12}$'),
    CONSTRAINT valid_key_hash CHECK (key_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS idx_download_keys_user ON download_keys(clerk_user_id);

CREATE TABLE IF NOT EXISTS download_key_usage (
    key_prefix TEXT NOT NULL REFERENCES download_keys(prefix),
    day DATE NOT NULL,
    downloads INTEGER NOT NULL CHECK (downloads >= 0),
    PRIMARY KEY (key_prefix, day)
);

COMMIT;
