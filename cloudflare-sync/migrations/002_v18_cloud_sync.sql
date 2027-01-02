-- Migration 002: Upgrade schema v17 -> v18 (Cloudflare D1 Sync Infrastructure)
-- Idempotent table creation. Column additions on existing tables are executed
-- safely via PRAGMA table_info checks when applied to an existing database.

CREATE TABLE IF NOT EXISTS sync_devices (
    device_id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK(role IN ('POS_NODE', 'ANDROID_PURCHASE', 'MANAGER_WEB')),
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'REVOKED')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS sync_pair_tickets (
    ticket TEXT PRIMARY KEY,
    role TEXT NOT NULL DEFAULT 'ANDROID_PURCHASE',
    pending_device_id TEXT,
    pending_model TEXT,
    pending_token_hash TEXT,
    approved INTEGER NOT NULL DEFAULT 0 CHECK(approved IN (0, 1)),
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_oplog (
    server_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    client_sync_id TEXT NOT NULL UNIQUE,
    device_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    op_type TEXT NOT NULL,
    entity_uid TEXT,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_applied_ops (
    client_sync_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    op_type TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    server_seq INTEGER NOT NULL,
    result_json TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conflict_type TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_ref TEXT NOT NULL,
    device_id TEXT NOT NULL,
    client_sync_id TEXT,
    local_payload_json TEXT NOT NULL,
    server_state_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN', 'RESOLVED_KEEP_SERVER', 'RESOLVED_KEEP_LOCAL', 'RESOLVED_MANUAL')),
    resolution_note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS sync_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    step TEXT NOT NULL,
    http_status INTEGER NOT NULL,
    elapsed_ms INTEGER NOT NULL,
    received_count INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sync_oplog_seq_device ON sync_oplog(server_seq, device_id);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_status_id ON sync_conflicts(status, id);
CREATE INDEX IF NOT EXISTS idx_sync_history_id_desc ON sync_history(id DESC);

INSERT OR REPLACE INTO app_meta (key, value) VALUES ('cloud_schema_version', '18');
INSERT OR IGNORE INTO app_meta (key, value)
SELECT 'store_id', substr(replace(value, '-', ''), 1, 24)
FROM app_meta WHERE key = 'database_id';
