-- Object scripts keyed by the Studio export bundle that carries them (served by the rooms
-- worker's POST /unity_assets/scripts/bulk), so a script follows its object into other
-- rooms and inventions.
--
-- Generated from packages/domain/src/studio-object-scripts.ts
-- (STUDIO_OBJECT_SCRIPT_SCHEMA_DDL) — keep in sync.
--
-- One row per exported prefab with scripts, written when its cloud build publishes; never
-- rewritten (a re-upload mints a new unity_asset_id). `disabled` is the staff kill switch.

CREATE TABLE IF NOT EXISTS studio_object_script (
  unity_asset_id TEXT PRIMARY KEY,
  cloud_build_id TEXT NOT NULL,
  room_id INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  created_by_account_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
  );
CREATE INDEX IF NOT EXISTS idx_studio_object_script_room ON studio_object_script(room_id);
CREATE INDEX IF NOT EXISTS idx_studio_object_script_author ON studio_object_script(created_by_account_id);
