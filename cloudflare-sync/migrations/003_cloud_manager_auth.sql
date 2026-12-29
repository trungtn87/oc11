-- Migration 003: Remote Manager Web Online auth & session tables (v18 -> v19)
-- Idempotent migration for Cloudflare D1 (oc11-pos).

CREATE TABLE IF NOT EXISTS cloud_manager_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'OWNER' CHECK(role IN ('OWNER', 'MANAGER')),
    password_hash TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS cloud_manager_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES cloud_manager_users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cloud_mgr_sessions_user ON cloud_manager_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_cloud_mgr_sessions_exp ON cloud_manager_sessions(expires_at);

INSERT OR IGNORE INTO sync_devices (device_id, role, name, token_hash, status)
VALUES ('manager-web', 'MANAGER_WEB', 'Ốc 11 Manager Online', 'session-managed-manager-web', 'ACTIVE');

INSERT OR REPLACE INTO app_meta (key, value) VALUES ('cloud_schema_version', '19');
