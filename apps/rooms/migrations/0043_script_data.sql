-- Data that room object scripts save and load (`rf.storage` in the client patch), served by
-- `/rooms/{roomId}/scriptdata/...`.
--
-- Generated from packages/domain/src/script-data-db.ts (SCRIPT_DATA_SCHEMA_DDL) — keep in sync.
--
-- One row per (room, account, key). `account_id` 0 is the room scope (shared by everyone in
-- the room); any other value is that player's own data. `value` is JSON text. `version`
-- starts at 1 and goes up by one on each write, for If-Match compare-and-set.

CREATE TABLE IF NOT EXISTS script_data (
  room_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (room_id, account_id, key)
  );
