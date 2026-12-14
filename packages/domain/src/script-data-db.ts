/**
 * Data that room object scripts save and load (the client patch's `rf.storage`), served by
 * the `rooms` worker under `/rooms/{roomId}/scriptdata/...`.
 *
 * One table, two scopes per room:
 * - player scope: one value per (room, account, key). Only that account reads or writes it.
 * - room scope: one value per (room, key), stored under account id {@link ROOM_SCOPE} (no
 *   account has id 0). Anyone who can see the room reads; the room's managers and staff write.
 *
 * Values are JSON text. Each row carries a `version` that starts at 1 and goes up by one on
 * every write, which is what `If-Match` compares for compare-and-set.
 *
 * The `rooms` worker owns the table (migrations/0043_script_data.sql).
 */

/** The `account_id` room-scope rows are stored under. */
export const ROOM_SCOPE = 0

/** Keys: 1-64 characters of `A-Z a-z 0-9 _ . -`. */
export const SCRIPT_DATA_KEY = /^[A-Za-z0-9_.-]{1,64}$/

/** Largest value, in UTF-8 bytes of its JSON text. */
export const SCRIPT_DATA_MAX_VALUE_BYTES = 16 * 1024

/** Most keys one player may hold in one room. */
export const SCRIPT_DATA_MAX_PLAYER_KEYS = 100

/** Most room-scope keys one room may hold. */
export const SCRIPT_DATA_MAX_ROOM_KEYS = 256

/** Schema DDL (mirror of the rooms worker's migrations/0043_script_data.sql). */
export const SCRIPT_DATA_SCHEMA_DDL: string[] = [
	`CREATE TABLE IF NOT EXISTS script_data (
		room_id INTEGER NOT NULL,
		account_id INTEGER NOT NULL,
		key TEXT NOT NULL,
		value TEXT NOT NULL,
		version INTEGER NOT NULL DEFAULT 1,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (room_id, account_id, key)
	)`,
	// migrations/0044_script_data_account.sql: the per-account key count.
	`CREATE INDEX IF NOT EXISTS idx_script_data_account ON script_data (account_id)`,
]

/**
 * Most player-scope keys one account may hold across every room. The per-room cap alone
 * lets one token fill every scripted room it can see.
 */
export const SCRIPT_DATA_MAX_ACCOUNT_KEYS = 1000

/** How many player-scope keys `accountId` holds across all rooms. */
export async function countAccountScriptData(db: D1Database, accountId: number): Promise<number> {
	const row = await db
		.prepare('SELECT COUNT(*) AS n FROM script_data WHERE account_id = ?1')
		.bind(accountId)
		.first<{ n: number }>()
	return row?.n ?? 0
}

/** Whether one key is stored. */
export async function scriptDataKeyExists(
	db: D1Database,
	roomId: number,
	accountId: number,
	key: string
): Promise<boolean> {
	return (
		(await db
			.prepare('SELECT 1 FROM script_data WHERE room_id = ?1 AND account_id = ?2 AND key = ?3')
			.bind(roomId, accountId, key)
			.first()) !== null
	)
}

/** Keys starting with this belong to the client patch's script runtime, not to scripts. */
export const SCRIPT_DATA_RESERVED_PREFIX = 'rf.'

/** Entries the runtime's saved spawn list holds at most (`ScriptSpawn::MaxSaved`). */
export const SCRIPT_DATA_MAX_SAVED_SPAWNS = 200

/**
 * Whether a write of `value` (parsed JSON) to `key` in the given scope is acceptable as far
 * as the runtime's reserved keys go. Only the room scope holds reserved keys, and only the
 * two the patch writes, each in its own shape:
 *   - `rf.spawnPolicy`: "owners", "anyone" or "nobody";
 *   - `rf.spawned`: `{ v: <number>, e: [entry, ...] }` with at most 200 entries, each the
 *     patch's stored form `["id", "template", [x,y,z], [x,y,z], ...]` (4 to 7 items).
 * `reserved` for any other `rf.` key (or one in the player scope), `invalid` for a known key
 * with a value of the wrong shape, `ok` otherwise.
 */
export function checkReservedScriptData(
	key: string,
	roomScope: boolean,
	value: unknown
): 'ok' | 'reserved' | 'invalid' {
	if (!key.startsWith(SCRIPT_DATA_RESERVED_PREFIX)) return 'ok'
	if (!roomScope) return 'reserved'
	if (key === 'rf.spawnPolicy')
		return value === 'owners' || value === 'anyone' || value === 'nobody' ? 'ok' : 'invalid'
	if (key === 'rf.spawned') {
		const doc = value as { v?: unknown; e?: unknown } | null
		return typeof doc === 'object' &&
			doc !== null &&
			!Array.isArray(doc) &&
			typeof doc.v === 'number' &&
			Array.isArray(doc.e) &&
			doc.e.length <= SCRIPT_DATA_MAX_SAVED_SPAWNS &&
			doc.e.every(
				(entry) =>
					Array.isArray(entry) &&
					entry.length >= 4 &&
					entry.length <= 7 &&
					typeof entry[0] === 'string' &&
					typeof entry[1] === 'string'
			)
			? 'ok'
			: 'invalid'
	}
	return 'reserved'
}

export interface ScriptDataValues {
	/** Each key's value, parsed. */
	values: Record<string, unknown>
	/** Each key's current version, for `If-Match`. */
	versions: Record<string, number>
}

/** Every value of one scope of a room: `accountId` is the player, or {@link ROOM_SCOPE}. */
export async function listScriptData(
	db: D1Database,
	roomId: number,
	accountId: number
): Promise<ScriptDataValues> {
	const { results } = await db
		.prepare(
			'SELECT key, value, version FROM script_data WHERE room_id = ?1 AND account_id = ?2 ORDER BY key'
		)
		.bind(roomId, accountId)
		.all<{ key: string; value: string; version: number }>()
	const values: Record<string, unknown> = {}
	const versions: Record<string, number> = {}
	for (const row of results) {
		try {
			values[row.key] = JSON.parse(row.value)
			versions[row.key] = row.version
		} catch {
			// Only validated JSON is ever stored; a row that does not parse is left out.
		}
	}
	return { values, versions }
}

export type PutScriptDataResult =
	| { ok: true; version: number }
	/** `If-Match` named a version the key is not at. `version` 0 and a null value: no such key. */
	| { ok: false; reason: 'conflict'; version: number; value: unknown }
	/** The scope already holds `maxKeys` other keys. */
	| { ok: false; reason: 'limit' }

/**
 * Store one value. `value` must already be validated JSON text within the size limit.
 *
 * `ifMatch` null writes unconditionally. Otherwise the write happens only when the key is at
 * that version, with 0 meaning "the key must not exist yet". The check and the write are one
 * statement, so two racing writers cannot both pass the same version; the key limit is
 * checked in that statement too.
 */
export async function putScriptData(
	db: D1Database,
	roomId: number,
	accountId: number,
	key: string,
	value: string,
	ifMatch: number | null,
	maxKeys: number
): Promise<PutScriptDataResult> {
	const written = await db
		.prepare(
			`INSERT INTO script_data (room_id, account_id, key, value, version, updated_at)
			 SELECT ?1, ?2, ?3, ?4, 1, ?5
			 WHERE (
				EXISTS (SELECT 1 FROM script_data WHERE room_id = ?1 AND account_id = ?2 AND key = ?3)
				OR (
					(?6 IS NULL OR ?6 = 0)
					AND (SELECT COUNT(*) FROM script_data WHERE room_id = ?1 AND account_id = ?2) < ?7
				)
			 )
			 ON CONFLICT(room_id, account_id, key) DO UPDATE
			 SET value = excluded.value, version = script_data.version + 1, updated_at = excluded.updated_at
			 WHERE ?6 IS NULL OR script_data.version = ?6
			 RETURNING version`
		)
		.bind(roomId, accountId, key, value, new Date().toISOString(), ifMatch, maxKeys)
		.first<{ version: number }>()
	if (written) return { ok: true, version: written.version }

	const current = await db
		.prepare(
			'SELECT value, version FROM script_data WHERE room_id = ?1 AND account_id = ?2 AND key = ?3'
		)
		.bind(roomId, accountId, key)
		.first<{ value: string; version: number }>()
	if (ifMatch !== null && (current?.version ?? 0) !== ifMatch) {
		let parsed: unknown = null
		try {
			if (current) parsed = JSON.parse(current.value)
		} catch {
			// As in the list read: an unparsable row reads as no value.
		}
		return { ok: false, reason: 'conflict', version: current?.version ?? 0, value: parsed }
	}
	return { ok: false, reason: 'limit' }
}

/** Remove one value. False when there was none. */
export async function deleteScriptData(
	db: D1Database,
	roomId: number,
	accountId: number,
	key: string
): Promise<boolean> {
	const result = await db
		.prepare('DELETE FROM script_data WHERE room_id = ?1 AND account_id = ?2 AND key = ?3')
		.bind(roomId, accountId, key)
		.run()
	return (result.meta.changes ?? 0) > 0
}
