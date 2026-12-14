-- Per-account count of player-scope script data (SCRIPT_DATA_MAX_ACCOUNT_KEYS), across rooms.
--
-- Generated from packages/domain/src/script-data-db.ts (SCRIPT_DATA_SCHEMA_DDL) — keep in sync.

CREATE INDEX IF NOT EXISTS idx_script_data_account ON script_data (account_id);
