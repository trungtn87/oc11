-- Migration 001: Upgrade schema v15 -> v17 (PIN accounts & sessions)
-- Matches backend/app/database.py on trungtn87/oc11 main.

CREATE TABLE IF NOT EXISTS login_accounts (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    role TEXT NOT NULL CHECK(role IN ('MANAGER', 'CASHIER')),
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0, 1)),
    pin_hash BLOB NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS login_sessions (
    token_hash BLOB PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES login_accounts(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS login_failures (
    host TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO app_meta (key, value)
VALUES ('pin_salt', lower(hex(randomblob(16))));
