import { STUDIO_SCRIPTING_ACCESS } from './avatar-studio'
import { Accessibility, Role } from './enums'
import { getPresence } from './presence-db'
import { hasRoomInviteTo } from './room-invites-db'
import { roomRoles } from './rooms-db'

import type { Room } from './rooms-db'

/**
 * Object scripts keyed by the Studio export bundle that carries them (`u`, the per-build
 * `unity_asset_id` of one exported Rec Room Object prefab). A cloud build whose scripts
 * document tags prefab entries with their prefab export id (`asset`, the manifest's
 * `Exports[].e`) gets one document per export, so a script follows its object into other
 * rooms and inventions: an invention already records the `u` it spawns from
 * (`ReferencedUnityAssetIds`). A row is never rewritten: a re-upload mints a new `u`.
 *
 * Generated into apps/studio/migrations/0006_studio_object_script.sql — keep in sync.
 * `disabled` is the staff kill switch for one export's scripts. Revoking the author's
 * `scripting` access bit switches off every export they built.
 */
export const STUDIO_OBJECT_SCRIPT_SCHEMA_DDL = [
	`CREATE TABLE IF NOT EXISTS studio_object_script (
  unity_asset_id TEXT PRIMARY KEY,
  cloud_build_id TEXT NOT NULL,
  room_id INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  created_by_account_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
  )`,
	`CREATE INDEX IF NOT EXISTS idx_studio_object_script_room ON studio_object_script(room_id)`,
	`CREATE INDEX IF NOT EXISTS idx_studio_object_script_author ON studio_object_script(created_by_account_id)`,
]

/** Most ids one `POST /unity_assets/scripts/bulk` may name. */
export const OBJECT_SCRIPTS_BULK_MAX_IDS = 50
/** Script bytes one bulk answer carries at most; ids past it come back in `more`. */
export const OBJECT_SCRIPTS_BULK_MAX_BYTES = 1024 * 1024
/** A Studio export bundle id: the lowercase v4 UUID the studio worker mints per export. */
export const OBJECT_SCRIPT_ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Where one export's scripts document lives in the CDN bucket. */
export const objectScriptsKey = (buildId: string, unityAssetId: string) =>
	`roomunityasset/studio-builds/${buildId}/objects/${unityAssetId}.json`
export const OBJECT_SCRIPTS_KEY = /^roomunityasset\/studio-builds\/[0-9]+\/objects\/[0-9a-f-]{36}\.json$/

export interface ServableObjectScript {
	unityAssetId: string
	roomId: number
	key: string
}

/**
 * The rows of `ids` whose scripts may be served right now: not killed by staff, and the
 * author still holds the `scripting` access bit. Checked at every serve, so a revocation
 * takes effect without touching any invention or save.
 */
export async function servableObjectScripts(
	db: D1Database,
	ids: string[]
): Promise<ServableObjectScript[]> {
	if (!ids.length) return []
	const { results } = await db
		.prepare(
			`SELECT o.unity_asset_id AS unityAssetId, o.room_id AS roomId, o.r2_key AS key
			 FROM studio_object_script o
			 JOIN avatar_studio_access a ON a.account_id = o.created_by_account_id
			 WHERE o.unity_asset_id IN (${ids.map(() => '?').join(',')})
			 AND o.disabled = 0 AND (a.flags & ?) <> 0`
		)
		.bind(...ids, STUDIO_SCRIPTING_ACCESS)
		.all<ServableObjectScript>()
	return results
}

/** The room that built a scripted export, by id; ids without object scripts are absent. */
export async function objectScriptRooms(
	db: D1Database,
	ids: string[]
): Promise<Map<string, number>> {
	const rooms = new Map<string, number>()
	if (!ids.length) return rooms
	const { results } = await db
		.prepare(
			`SELECT unity_asset_id AS id, room_id AS roomId FROM studio_object_script
			 WHERE unity_asset_id IN (${ids.map(() => '?').join(',')})`
		)
		.bind(...ids)
		.all<{ id: string; roomId: number }>()
	for (const row of results) rooms.set(row.id, row.roomId)
	return rooms
}

/**
 * Which of an invention save's `referencedUnityAssetIds` carry object scripts the saver
 * has no claim to. An invention spreads its objects, and their scripts, to every room it is
 * spawned in, so naming a scripted export is allowed only when the saver could have got it
 * in the game:
 *   - the room that built it is public or unlisted, or the saver created it, holds a role
 *     on it, has an invite to it, or is in it now (live presence); or
 *   - one of the inventions the save references already carries it.
 * Ids without object scripts are never refused here: bundles stay as public as before.
 * Returns lowercase ids.
 */
export async function unclaimedObjectScriptIds(
	db: D1Database,
	accountId: number,
	ids: string[],
	referencedInventionAssetIds: Iterable<string> = []
): Promise<Set<string>> {
	const rooms = await objectScriptRooms(
		db,
		[...new Set(ids.map((id) => id.toLowerCase()))].slice(0, 500)
	)
	const unclaimed = new Set<string>()
	if (!rooms.size) return unclaimed
	const inherited = new Set([...referencedInventionAssetIds].map((id) => id.toLowerCase()))
	const verdicts = new Map<number, boolean>()
	let presenceRoom: number | null | undefined
	for (const [id, roomId] of rooms) {
		if (inherited.has(id)) continue
		let allowed = verdicts.get(roomId)
		if (allowed === undefined) {
			const row = await db
				.prepare('SELECT data FROM room WHERE room_id=?')
				.bind(roomId)
				.first<{ data: string }>()
			const room = row ? (JSON.parse(row.data) as Room) : null
			allowed = false
			if (room) {
				if (
					room.Accessibility === Accessibility.Public ||
					room.Accessibility === Accessibility.Unlisted ||
					room.CreatorAccountId === accountId ||
					roomRoles(room).some((r) => r.AccountId === accountId && r.Role !== Role.None)
				)
					allowed = true
				else {
					if (presenceRoom === undefined)
						presenceRoom =
							(await getPresence<{ roomId?: number }>(db, accountId))?.roomInstance?.roomId ??
							null
					allowed =
						presenceRoom === roomId || (await hasRoomInviteTo(db, accountId, roomId))
				}
			}
			verdicts.set(roomId, allowed)
		}
		if (!allowed) unclaimed.add(id)
	}
	return unclaimed
}

/**
 * Whether a script that came from export `origin` may write the `room` scope of `roomId`'s
 * script data. Scripts run on every client with that player's token, so an invention script
 * spawned into someone else's room would otherwise write that room's shared data as its
 * owner (a confused deputy). Only scripts built in this room may.
 */
export async function objectScriptMayWriteRoom(
	db: D1Database,
	origin: string,
	roomId: number
): Promise<boolean> {
	return (await objectScriptRooms(db, [origin])).get(origin) === roomId
}

/** The R2 key shape of a cloud build's room scripts document (`studio` worker, finish). */
export const ROOM_SCRIPTS_KEY = /^roomunityasset\/studio-builds\/[0-9]+\/scripts\.json$/

/** Where a cloud build's room scripts document lives in the CDN bucket. */
const ROOM_SCRIPTS_PREFIX = 'roomunityasset/studio-builds/'

export interface ServableRoomScripts {
	/** The subroom whose CURRENT save names the document. */
	subRoomId: number
	/** The document's R2 key. */
	key: string
}

/**
 * The room scripts documents of `roomId`'s subrooms (one subroom when `subRoomId` is given)
 * that may be served right now: the current save names a cloud build's `scripts.json`, that
 * build exists, and the account that started it still holds the `scripting` access bit.
 * Checked at every serve, like {@link servableObjectScripts}, so revoking the bit switches
 * off every room document that account built, clones and restored saves included. The
 * room's own `RecFlareScriptsDisabled` switch is the caller's to check.
 */
export async function servableRoomScripts(
	db: D1Database,
	roomId: number,
	subRoomId: number | null = null
): Promise<ServableRoomScripts[]> {
	const { results } = await db
		.prepare(
			`SELECT s.sub_room_id AS subRoomId, json_extract(sv.data, '$.RecFlareScripts') AS key
			 FROM subroom s
			 JOIN subroom_save sv
			   ON sv.sub_room_data_save_id = s.current_save_id AND sv.sub_room_id = s.sub_room_id
			 JOIN studio_cloud_build b
			   ON b.cloud_build_id = substr(json_extract(sv.data, '$.RecFlareScripts'), ?4,
			      length(json_extract(sv.data, '$.RecFlareScripts')) - ?4 - 12)
			 JOIN avatar_studio_access a ON a.account_id = b.created_by_account_id
			 WHERE s.room_id = ?1 AND (?2 IS NULL OR s.sub_room_id = ?2)
			 AND json_type(sv.data, '$.RecFlareScripts') = 'text'
			 AND json_extract(sv.data, '$.RecFlareScripts') = ?5 || b.cloud_build_id || '/scripts.json'
			 AND (a.flags & ?3) <> 0
			 ORDER BY s.sub_room_id`
		)
		.bind(
			roomId,
			subRoomId,
			STUDIO_SCRIPTING_ACCESS,
			ROOM_SCRIPTS_PREFIX.length + 1,
			ROOM_SCRIPTS_PREFIX
		)
		.all<ServableRoomScripts>()
	return results.filter((row) => ROOM_SCRIPTS_KEY.test(row.key))
}

/**
 * Whether export `unityAssetId` has object scripts that may run right now (not switched off
 * by staff, author keeps the `scripting` bit).
 */
export async function objectScriptServable(db: D1Database, unityAssetId: string): Promise<boolean> {
	return (await servableObjectScripts(db, [unityAssetId])).length > 0
}

/**
 * Staff kill switch for one export's object scripts. False when no such export has
 * object scripts.
 */
export async function setObjectScriptDisabled(
	db: D1Database,
	unityAssetId: string,
	disabled: boolean
): Promise<boolean> {
	const result = await db
		.prepare('UPDATE studio_object_script SET disabled = ?2 WHERE unity_asset_id = ?1')
		.bind(unityAssetId, disabled ? 1 : 0)
		.run()
	return (result.meta.changes ?? 0) > 0
}
