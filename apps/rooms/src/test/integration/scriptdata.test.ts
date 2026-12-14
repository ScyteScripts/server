import { adminSecretsStore, env, SELF } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'

import {
	AVATAR_STUDIO_SCHEMA,
	cloneRoom,
	cloneSubRoom,
	CURATED_LIST_SCHEMA_DDL,
	deleteRoom,
	PRESENCE_SCHEMA_DDL,
	RATE_LIMIT_SCHEMA_DDL,
	RELATIONSHIP_SCHEMA_DDL,
	Role,
	ROOM_INSTANCE_SCHEMA_DDL,
	ROOM_INVITE_SCHEMA_DDL,
	ROOM_SCHEMA_DDL,
	SCRIPT_DATA_MAX_ACCOUNT_KEYS,
	SCRIPT_DATA_MAX_PLAYER_KEYS,
	SCRIPT_DATA_MAX_ROOM_KEYS,
	SCRIPT_DATA_MAX_VALUE_BYTES,
	seedRoomWithSubRooms,
	setSubRoomSaveUnityAssetId,
	STUDIO_CLOUD_BUILD_SCHEMA_DDL,
	STUDIO_OBJECT_SCRIPT_SCHEMA_DDL,
	SUBROOM_SCHEMA_DDL,
	UNITY_ASSET_SCHEMA_DDL,
} from '@repo/domain'

import { SCHEMA_DDL as CUSTOM_AVATAR_ITEM_SCHEMA_DDL } from '../../../../api/src/custom-avatar-items-db'
import { SCHEMA_DDL as INVENTION_SCHEMA_DDL } from '../../../../api/src/inventions-db'

import type { Env } from '../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

const ORIGIN = 'https://example.com'
const TEST_SECRET = 'test-signing-key'

function b64url(input: ArrayBuffer | string): string {
	const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** A token the way the `auth` worker mints one; `roles` is its `role` claim. */
async function bearer(sub: number, roles?: string[]): Promise<Record<string, string>> {
	const now = Math.floor(Date.now() / 1000)
	const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
		JSON.stringify({ sub: String(sub), exp: now + 3600, ...(roles && { role: roles }) })
	)}`
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(TEST_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
	return { Authorization: `Bearer ${signingInput}.${b64url(sig)}` }
}

// Accounts: 10 owns the rooms, 11 co-owns them, 12 and 13 are ordinary players.
const OWNER = 10
const CO_OWNER = 11
const PLAYER = 12
const OTHER = 13

// Rooms: PUBLIC and SECOND are public, PRIVATE is unpublished.
const PUBLIC = 7001
const SECOND = 7002
const PRIVATE = 7003

const save = (extra: Record<string, unknown> = {}) => ({
	UnitySubAssets: [],
	ReferencedUnityAssets: [],
	DataBlob: 'scene-blob',
	DataBlobHash: null,
	ReferencedUnityAssetIds: [],
	PersistenceVersion: 1,
	OMVersion: 0,
	UgcSubVersion: 0,
	SavedByAccountId: OWNER,
	Description: '',
	Tags: [],
	ModerationState: 0,
	CreatedAt: '2026-12-13T00:00:00.000Z',
	...extra,
})

// The cloud build whose room scripts every scripted test room runs.
const BUILD = '7000'
const BUILD_KEY = `roomunityasset/studio-builds/${BUILD}/scripts.json`
// A public room whose saves carry no scripts.
const UNSCRIPTED = 7004

async function seedRoom(RoomId: number, Accessibility: number, scripted = true): Promise<void> {
	await seedRoomWithSubRooms(env.DB, {
		RoomId,
		Name: `ScriptData${RoomId}`,
		CreatorAccountId: OWNER,
		Accessibility,
		CloningAllowed: true,
		Roles: [
			{ AccountId: OWNER, Role: Role.Creator, LastChangedByAccountId: null, InvitedRole: 0 },
			{ AccountId: CO_OWNER, Role: Role.CoOwner, LastChangedByAccountId: OWNER, InvitedRole: 0 },
		],
		SubRooms: [
			{
				SubRoomId: RoomId * 10 + 1,
				Name: 'Home',
				UnitySceneId: '76d98498-60a1-430c-ab76-b54a29b7a163',
				MaxPlayers: 8,
				Accessibility: 1,
				CurrentSave: save(),
			},
		],
	})
	// Only the cloud build finish sets the key; a seeded save cannot carry it.
	if (scripted)
		await env.DB.prepare(
			"UPDATE subroom_save SET data = json_set(data, '$.RecFlareScripts', ?2) WHERE sub_room_id = ?1"
		)
			.bind(RoomId * 10 + 1, BUILD_KEY)
			.run()
}

beforeAll(async () => {
	await adminSecretsStore(env.JWT_SECRET).create(TEST_SECRET)
	for (const ddl of [
		ROOM_SCHEMA_DDL,
		SUBROOM_SCHEMA_DDL,
		ROOM_INSTANCE_SCHEMA_DDL,
		PRESENCE_SCHEMA_DDL,
		RELATIONSHIP_SCHEMA_DDL,
		ROOM_INVITE_SCHEMA_DDL,
		UNITY_ASSET_SCHEMA_DDL,
		CURATED_LIST_SCHEMA_DDL,
		STUDIO_CLOUD_BUILD_SCHEMA_DDL,
		// Owned by `api`; every room read joins them in.
		CUSTOM_AVATAR_ITEM_SCHEMA_DDL,
		INVENTION_SCHEMA_DDL,
		AVATAR_STUDIO_SCHEMA,
		RATE_LIMIT_SCHEMA_DDL,
		STUDIO_OBJECT_SCRIPT_SCHEMA_DDL,
	]) {
		for (const stmt of ddl) await env.DB.prepare(stmt).run()
	}
	// Build 7000 (room scripts) was started by the owner, who holds the `scripting` bit.
	await env.DB.prepare("INSERT INTO avatar_studio_access VALUES (?1, 16, 'now', 'now')")
		.bind(OWNER)
		.run()
	for (const build of [BUILD, '77'])
		await env.DB.prepare(
			`INSERT INTO studio_cloud_build
			 (cloud_build_id, room_id, sub_room_id, sub_room_data_save_id, unity_asset_id,
			  created_by_account_id, started_at, completed_at, error)
			 VALUES (?1, ?2, ?3, 0, 'aa000000-0000-4000-8000-000000000000', ?4, 'now', 'now', NULL)`
		)
			.bind(build, PUBLIC, PUBLIC * 10 + 1, OWNER)
			.run()
	await env.CDN_ASSETS.put(
		BUILD_KEY,
		JSON.stringify({ version: 1, scripts: [{ path: 'Root', source: 'rf.log(1)' }] })
	)
	await seedRoom(PUBLIC, 1)
	await seedRoom(SECOND, 1)
	await seedRoom(PRIVATE, 0)
	await seedRoom(UNSCRIPTED, 1, false)
})

type Init = { as?: number; roles?: string[]; ifMatch?: string }

async function call(method: string, path: string, init: Init = {}, body?: string) {
	return SELF.fetch(`${ORIGIN}${path}`, {
		method,
		headers: {
			...(init.as === undefined ? {} : await bearer(init.as, init.roles)),
			...(init.ifMatch === undefined ? {} : { 'If-Match': init.ifMatch }),
			...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
		},
		body,
	})
}
const get = (path: string, init?: Init) => call('GET', path, init)
const put = (path: string, value: unknown, init?: Init) =>
	call('PUT', path, init, JSON.stringify(value))
const del = (path: string, init?: Init) => call('DELETE', path, init)
const clear = async () => {
	await env.DB.prepare('DELETE FROM script_data').run()
	await env.DB.prepare('DELETE FROM rate_limit').run()
}

describe('script data', () => {
	it('refuses every route without an account token', async () => {
		for (const scope of ['me', 'room']) {
			const list = await get(`/rooms/${PUBLIC}/scriptdata/${scope}`)
			expect(list.status).toBe(401)
			expect(await list.json()).toEqual({ error: 'Unauthorized' })
			expect((await put(`/rooms/${PUBLIC}/scriptdata/${scope}/k`, 1)).status).toBe(401)
			expect((await del(`/rooms/${PUBLIC}/scriptdata/${scope}/k`)).status).toBe(401)
		}
		// A token that does not verify is no token.
		const forged = await SELF.fetch(`${ORIGIN}/rooms/${PUBLIC}/scriptdata/me`, {
			headers: { Authorization: 'Bearer not.a.token' },
		})
		expect(forged.status).toBe(401)
		expect(
			(await env.DB.prepare('SELECT COUNT(*) AS n FROM script_data').first<{ n: number }>())?.n
		).toBe(0)
	})

	it('player scope stores, lists and deletes the caller’s own values only', async () => {
		await clear()
		const me = `/rooms/${PUBLIC}/scriptdata/me`
		expect(await (await get(me, { as: PLAYER })).json()).toEqual({ values: {}, versions: {} })

		const first = await put(`${me}/score`, { best: 12, tags: ['a', 'b'] }, { as: PLAYER })
		expect(first.status).toBe(200)
		expect(await first.json()).toEqual({ version: 1 })
		expect(await (await put(`${me}/name.v2-x_`, 'text', { as: PLAYER })).json()).toEqual({
			version: 1,
		})
		expect(await (await put(`${me}/score`, { best: 13 }, { as: PLAYER })).json()).toEqual({
			version: 2,
		})

		const listed = await get(me, { as: PLAYER })
		expect(listed.headers.get('cache-control')).toBe('no-store')
		expect(await listed.json()).toEqual({
			values: { 'name.v2-x_': 'text', score: { best: 13 } },
			versions: { 'name.v2-x_': 1, score: 2 },
		})

		// Another player and another room see none of it, and write their own rows.
		expect(await (await get(me, { as: OTHER })).json()).toEqual({ values: {}, versions: {} })
		expect(await (await get(`/rooms/${SECOND}/scriptdata/me`, { as: PLAYER })).json()).toEqual({
			values: {},
			versions: {},
		})
		expect((await put(`${me}/score`, 1, { as: OTHER })).status).toBe(200)
		expect((await del(`${me}/score`, { as: OTHER })).status).toBe(200)
		expect(await (await get(me, { as: PLAYER })).json()).toMatchObject({
			values: { score: { best: 13 } },
		})
		// Nor does it leak into the room scope.
		expect(await (await get(`/rooms/${PUBLIC}/scriptdata/room`, { as: PLAYER })).json()).toEqual({
			values: {},
			versions: {},
		})

		expect(await (await del(`${me}/score`, { as: PLAYER })).json()).toEqual({ deleted: true })
		expect(await (await del(`${me}/score`, { as: PLAYER })).json()).toEqual({ deleted: false })
		expect(await (await get(me, { as: PLAYER })).json()).toEqual({
			values: { 'name.v2-x_': 'text' },
			versions: { 'name.v2-x_': 1 },
		})
		// A key written again after a delete starts over at version 1.
		expect(await (await put(`${me}/score`, 0, { as: PLAYER })).json()).toEqual({ version: 1 })
	})

	it('room scope is readable by anyone who sees the room and writable by managers and staff', async () => {
		await clear()
		const room = `/rooms/${PUBLIC}/scriptdata/room`

		const refused = await put(`${room}/door`, 'open', { as: PLAYER })
		expect(refused.status).toBe(403)
		expect(await refused.json()).toMatchObject({ error: 'forbidden' })
		expect((await del(`${room}/door`, { as: PLAYER })).status).toBe(403)

		expect(await (await put(`${room}/door`, 'open', { as: OWNER })).json()).toEqual({ version: 1 })
		expect(await (await put(`${room}/door`, 'shut', { as: CO_OWNER })).json()).toEqual({
			version: 2,
		})
		expect(
			await (await put(`${room}/door`, 'ajar', { as: OTHER, roles: ['moderator'] })).json()
		).toEqual({ version: 3 })
		expect(
			await (await put(`${room}/lamp`, true, { as: OTHER, roles: ['developer'] })).json()
		).toEqual({ version: 1 })

		// Every player reads the same values.
		for (const as of [PLAYER, OTHER, OWNER]) {
			expect(await (await get(room, { as })).json()).toEqual({
				values: { door: 'ajar', lamp: true },
				versions: { door: 3, lamp: 1 },
			})
		}
		expect(await (await del(`${room}/lamp`, { as: CO_OWNER })).json()).toEqual({ deleted: true })
		expect((await get(room, { as: PLAYER })).status).toBe(200)
	})

	it('validates keys, JSON and the value size', async () => {
		await clear()
		const me = `/rooms/${PUBLIC}/scriptdata/me`
		for (const key of ['has%20space', 'a'.repeat(65), 'sl%2Fash', 'caf%C3%A9', 'semi;colon']) {
			const res = await put(`${me}/${key}`, 1, { as: PLAYER })
			expect(res.status, key).toBe(400)
			expect(await res.json()).toMatchObject({ error: 'invalid_key' })
			expect((await del(`${me}/${key}`, { as: PLAYER })).status, key).toBe(400)
		}
		expect((await put(`${me}/${'a'.repeat(64)}`, 1, { as: PLAYER })).status).toBe(200)

		for (const body of ['', '{', 'undefined', '{"a":1} trailing']) {
			const res = await call('PUT', `${me}/k`, { as: PLAYER }, body)
			expect(res.status, body).toBe(400)
			expect(await res.json()).toMatchObject({ error: 'invalid_json' })
		}
		// Any JSON value is fine, null included.
		for (const value of [null, 0, false, '', [], {}]) {
			expect((await put(`${me}/any`, value, { as: PLAYER })).status).toBe(200)
		}

		// A JSON string of exactly the limit (two quotes included) fits; one byte more does not.
		const atLimit = 'x'.repeat(SCRIPT_DATA_MAX_VALUE_BYTES - 2)
		expect((await put(`${me}/big`, atLimit, { as: PLAYER })).status).toBe(200)
		const over = await put(`${me}/big`, `${atLimit}x`, { as: PLAYER })
		expect(over.status).toBe(413)
		expect(await over.json()).toMatchObject({ error: 'value_too_large' })
		// Multi-byte text counts in bytes, not characters.
		expect(
			(await put(`${me}/big`, 'é'.repeat(SCRIPT_DATA_MAX_VALUE_BYTES / 2), { as: PLAYER })).status
		).toBe(413)
		const stored = (await (await get(me, { as: PLAYER })).json()) as { values: { big: string } }
		expect(stored.values.big).toBe(atLimit)
	})

	it('caps the keys of a player and of a room', async () => {
		await clear()
		const fill = (accountId: number, count: number) =>
			env.DB.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
				 INSERT INTO script_data (room_id, account_id, key, value, version, updated_at)
				 SELECT ?1, ?2, 'k' || i, '1', 1, '2026-12-13T00:00:00.000Z' FROM n`
			)
				.bind(PUBLIC, accountId, count)
				.run()

		await fill(PLAYER, SCRIPT_DATA_MAX_PLAYER_KEYS - 1)
		const me = `/rooms/${PUBLIC}/scriptdata/me`
		expect((await put(`${me}/last`, 1, { as: PLAYER })).status).toBe(200)
		const full = await put(`${me}/extra`, 1, { as: PLAYER })
		expect(full.status).toBe(400)
		expect(await full.json()).toMatchObject({ error: 'too_many_keys' })
		// An existing key still updates at the limit, and a delete frees a slot.
		expect(await (await put(`${me}/last`, 2, { as: PLAYER })).json()).toEqual({ version: 2 })
		expect((await del(`${me}/k1`, { as: PLAYER })).status).toBe(200)
		expect((await put(`${me}/extra`, 1, { as: PLAYER })).status).toBe(200)
		// The limit is per player and per room.
		expect((await put(`${me}/mine`, 1, { as: OTHER })).status).toBe(200)
		expect((await put(`/rooms/${SECOND}/scriptdata/me/elsewhere`, 1, { as: PLAYER })).status).toBe(
			200
		)

		await fill(0, SCRIPT_DATA_MAX_ROOM_KEYS)
		const room = `/rooms/${PUBLIC}/scriptdata/room`
		const roomFull = await put(`${room}/extra`, 1, { as: OWNER })
		expect(roomFull.status).toBe(400)
		expect(await roomFull.json()).toMatchObject({ error: 'too_many_keys' })
		expect((await put(`${room}/k1`, 2, { as: OWNER })).status).toBe(200)
		const listed = (await (await get(room, { as: PLAYER })).json()) as {
			values: Record<string, unknown>
		}
		expect(Object.keys(listed.values)).toHaveLength(SCRIPT_DATA_MAX_ROOM_KEYS)
	})

	it('If-Match makes a write compare-and-set', async () => {
		await clear()
		const key = `/rooms/${PUBLIC}/scriptdata/room/counter`

		// A version for a key that does not exist yet is a mismatch against version 0.
		const missing = await put(key, 1, { as: OWNER, ifMatch: '3' })
		expect(missing.status).toBe(409)
		expect(await missing.json()).toMatchObject({
			error: 'version_mismatch',
			version: 0,
			value: null,
		})

		// 0 means "create only".
		expect(await (await put(key, 1, { as: OWNER, ifMatch: '0' })).json()).toEqual({ version: 1 })
		const exists = await put(key, 99, { as: OWNER, ifMatch: '0' })
		expect(exists.status).toBe(409)
		expect(await exists.json()).toMatchObject({ error: 'version_mismatch', version: 1, value: 1 })

		// The matching version writes; a quoted ETag-style version is accepted too.
		expect(await (await put(key, 2, { as: OWNER, ifMatch: '1' })).json()).toEqual({ version: 2 })
		expect(await (await put(key, 3, { as: CO_OWNER, ifMatch: '"2"' })).json()).toEqual({
			version: 3,
		})

		// A stale writer loses, is told the current value, and nothing changes.
		const stale = await put(key, { lost: true }, { as: OWNER, ifMatch: '2' })
		expect(stale.status).toBe(409)
		expect(await stale.json()).toMatchObject({ error: 'version_mismatch', version: 3, value: 3 })
		expect(await (await get(`/rooms/${PUBLIC}/scriptdata/room`, { as: PLAYER })).json()).toEqual({
			values: { counter: 3 },
			versions: { counter: 3 },
		})

		// Two writers racing on the same version: exactly one wins.
		const race = await Promise.all([
			put(key, 'a', { as: OWNER, ifMatch: '3' }),
			put(key, 'b', { as: CO_OWNER, ifMatch: '3' }),
		])
		expect(race.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409])

		for (const bad of ['abc', '-1', '1.5', 'W/"1"']) {
			const res = await put(key, 1, { as: OWNER, ifMatch: bad })
			expect(res.status, bad).toBe(400)
			expect(await res.json()).toMatchObject({ error: 'invalid_if_match' })
		}
		// Player scope compares the same way.
		const mine = `/rooms/${PUBLIC}/scriptdata/me/counter`
		expect((await put(mine, 1, { as: PLAYER, ifMatch: '0' })).status).toBe(200)
		expect((await put(mine, 2, { as: PLAYER, ifMatch: '0' })).status).toBe(409)
	})

	it('hides rooms the caller cannot see and unknown rooms', async () => {
		await clear()
		for (const path of [`/rooms/${PRIVATE}/scriptdata`, '/rooms/999999/scriptdata']) {
			for (const scope of ['me', 'room']) {
				const list = await get(`${path}/${scope}`, { as: PLAYER })
				expect(list.status, path).toBe(404)
				expect(await list.json()).toMatchObject({ error: 'not_found' })
				expect((await put(`${path}/${scope}/k`, 1, { as: PLAYER })).status).toBe(404)
				expect((await del(`${path}/${scope}/k`, { as: PLAYER })).status).toBe(404)
			}
		}
		// Its owner, its co-owner and staff reach an unpublished room.
		expect((await put(`/rooms/${PRIVATE}/scriptdata/room/k`, 1, { as: OWNER })).status).toBe(200)
		expect((await get(`/rooms/${PRIVATE}/scriptdata/room`, { as: CO_OWNER })).status).toBe(200)
		expect(
			(await put(`/rooms/${PRIVATE}/scriptdata/me/k`, 1, { as: OTHER, roles: ['developer'] }))
				.status
		).toBe(200)
		// So does a player whose live presence puts them in it.
		const now = Math.floor(Date.now() / 1000)
		await env.DB.prepare('INSERT OR REPLACE INTO presence (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					accountId: PLAYER,
					roomInstance: { roomInstanceId: 1, roomId: PRIVATE, subRoomId: PRIVATE * 10 + 1 },
					expiresAt: now + 900,
				})
			)
			.run()
		expect(await (await get(`/rooms/${PRIVATE}/scriptdata/room`, { as: PLAYER })).json()).toEqual({
			values: { k: 1 },
			versions: { k: 1 },
		})
		expect((await put(`/rooms/${PRIVATE}/scriptdata/me/k`, 1, { as: PLAYER })).status).toBe(200)
		expect((await put(`/rooms/${PRIVATE}/scriptdata/room/k`, 2, { as: PLAYER })).status).toBe(403)
		await env.DB.prepare('DELETE FROM presence').run()
	})

	it('the per-room kill switch empties reads and refuses writes', async () => {
		await clear()
		expect((await put(`/rooms/${SECOND}/scriptdata/me/k`, 1, { as: PLAYER })).status).toBe(200)
		expect((await put(`/rooms/${SECOND}/scriptdata/room/k`, 1, { as: OWNER })).status).toBe(200)
		await env.DB.prepare(
			"UPDATE room SET data = json_set(data, '$.RecFlareScriptsDisabled', json('true')) WHERE room_id = ?1"
		)
			.bind(SECOND)
			.run()
		for (const scope of ['me', 'room']) {
			const as = scope === 'me' ? PLAYER : OWNER
			expect(await (await get(`/rooms/${SECOND}/scriptdata/${scope}`, { as })).json()).toEqual({
				values: {},
				versions: {},
			})
			const write = await put(`/rooms/${SECOND}/scriptdata/${scope}/k`, 2, { as })
			expect(write.status).toBe(403)
			expect(await write.json()).toMatchObject({ error: 'scripts_disabled' })
			expect((await del(`/rooms/${SECOND}/scriptdata/${scope}/k`, { as })).status).toBe(403)
		}
		// Staff are refused as well: the switch is for the room, not the caller.
		expect(
			(await put(`/rooms/${SECOND}/scriptdata/room/k`, 2, { as: OTHER, roles: ['developer'] }))
				.status
		).toBe(403)
		// Switching it back on serves what was stored before, untouched.
		await env.DB.prepare(
			"UPDATE room SET data = json_remove(data, '$.RecFlareScriptsDisabled') WHERE room_id = ?1"
		)
			.bind(SECOND)
			.run()
		expect(await (await get(`/rooms/${SECOND}/scriptdata/room`, { as: PLAYER })).json()).toEqual({
			values: { k: 1 },
			versions: { k: 1 },
		})
	})

	it('deleting a room deletes its script data', async () => {
		await clear()
		await seedRoom(7009, 1)
		expect((await put('/rooms/7009/scriptdata/me/k', 1, { as: PLAYER })).status).toBe(200)
		expect((await put('/rooms/7009/scriptdata/room/k', 1, { as: OWNER })).status).toBe(200)
		expect((await put(`/rooms/${PUBLIC}/scriptdata/me/k`, 1, { as: PLAYER })).status).toBe(200)
		await deleteRoom(env.DB, 7009)
		const { results } = await env.DB.prepare('SELECT room_id FROM script_data').all()
		expect(results).toEqual([{ room_id: PUBLIC }])
	})
})

describe('script data abuse limits', () => {
	it('refuses writes where no script of a still-authorized author runs', async () => {
		await clear()
		const unscripted = await put(`/rooms/${UNSCRIPTED}/scriptdata/me/k`, 1, { as: PLAYER })
		expect(unscripted.status).toBe(403)
		expect(await unscripted.json()).toMatchObject({ error: 'no_scripts' })
		expect((await del(`/rooms/${UNSCRIPTED}/scriptdata/me/k`, { as: PLAYER })).status).toBe(403)
		// Reads still answer, empty.
		expect((await get(`/rooms/${UNSCRIPTED}/scriptdata/me`, { as: PLAYER })).status).toBe(200)
		// Staff may write anyway, to repair data.
		expect(
			(await put(`/rooms/${UNSCRIPTED}/scriptdata/room/k`, 1, { as: OTHER, roles: ['developer'] }))
				.status
		).toBe(200)

		// Revoking the build author's `scripting` bit stops every write at the next request.
		await env.DB.prepare('UPDATE avatar_studio_access SET flags = 0 WHERE account_id = ?1')
			.bind(OWNER)
			.run()
		try {
			const revoked = await put(`/rooms/${PUBLIC}/scriptdata/me/k`, 1, { as: PLAYER })
			expect(revoked.status).toBe(403)
			expect(await revoked.json()).toMatchObject({ error: 'no_scripts' })
			expect((await put(`/rooms/${PUBLIC}/scriptdata/room/k`, 1, { as: OWNER })).status).toBe(403)
		} finally {
			await env.DB.prepare('UPDATE avatar_studio_access SET flags = 16 WHERE account_id = ?1')
				.bind(OWNER)
				.run()
		}
		expect((await put(`/rooms/${PUBLIC}/scriptdata/me/k`, 1, { as: PLAYER })).status).toBe(200)
	})

	it('keeps the runtime’s rf. keys to their own shapes and the room scope', async () => {
		await clear()
		const room = `/rooms/${PUBLIC}/scriptdata/room`
		const me = `/rooms/${PUBLIC}/scriptdata/me`
		for (const policy of ['owners', 'anyone', 'nobody'])
			expect((await put(`${room}/rf.spawnPolicy`, policy, { as: OWNER })).status).toBe(200)
		const bad = await put(`${room}/rf.spawnPolicy`, 'everyone', { as: OWNER })
		expect(bad.status).toBe(400)
		expect(await bad.json()).toMatchObject({ error: 'invalid_value' })
		expect(
			(
				await put(
					`${room}/rf.spawned`,
					{ v: 1, e: [['ab12', 'Library/Lamp', [0, 1, 2], [0, 90, 0]]] },
					{ as: OWNER }
				)
			).status
		).toBe(200)
		for (const value of [
			{ v: 1, e: [{ id: 'x' }] },
			{ v: 1, e: 'x' },
			[1],
			{ v: 1, e: Array.from({ length: 201 }, () => ['ab12', 'T', [0, 0, 0], [0, 0, 0]]) },
		])
			expect((await put(`${room}/rf.spawned`, value, { as: OWNER })).status).toBe(400)
		// Only managers write them, like every room key.
		expect((await put(`${room}/rf.spawnPolicy`, 'anyone', { as: PLAYER })).status).toBe(403)
		// Unknown rf. keys and the player scope are refused.
		const other = await put(`${room}/rf.other`, 1, { as: OWNER })
		expect(other.status).toBe(403)
		expect(await other.json()).toMatchObject({ error: 'reserved_key' })
		expect((await put(`${me}/rf.spawned`, { v: 1, e: [] }, { as: PLAYER })).status).toBe(403)
		// The runtime never names a script origin, so one that does is a script.
		const scripted = await SELF.fetch(`${ORIGIN}${room}/rf.spawnPolicy`, {
			method: 'PUT',
			headers: {
				...(await bearer(OWNER)),
				'Content-Type': 'application/json',
				'X-RecFlare-Script-Origin': 'aa000000-0000-4000-8000-000000000000',
			},
			body: '"anyone"',
		})
		expect(scripted.status).toBe(403)
		expect(await scripted.json()).toMatchObject({ error: 'reserved_key' })
	})

	it('caps the keys one player holds across every room', async () => {
		await clear()
		await env.DB.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
			 INSERT INTO script_data (room_id, account_id, key, value, version, updated_at)
			 SELECT 100000 + i, ?1, 'k', '1', 1, 'now' FROM n`
		)
			.bind(PLAYER, SCRIPT_DATA_MAX_ACCOUNT_KEYS)
			.run()
		const full = await put(`/rooms/${PUBLIC}/scriptdata/me/new`, 1, { as: PLAYER })
		expect(full.status).toBe(400)
		expect(await full.json()).toMatchObject({ error: 'too_many_keys' })
		// The room scope is the room's, not the writer's.
		expect((await put(`/rooms/${PUBLIC}/scriptdata/room/new`, 1, { as: OWNER })).status).toBe(200)
	})

	it('rate-limits each account', async () => {
		await clear()
		await env.DB.prepare(
			'INSERT INTO rate_limit (key, window_started_at, count) VALUES (?1, ?2, 100000), (?3, ?2, 100000)'
		)
			.bind(
				`rf-scripts:data-write:${PLAYER}`,
				Math.floor(Date.now() / 1000),
				`rf-scripts:data-read:${PLAYER}`
			)
			.run()
		const write = await put(`/rooms/${PUBLIC}/scriptdata/me/k`, 1, { as: PLAYER })
		expect(write.status).toBe(429)
		expect(write.headers.get('Retry-After')).toBeTruthy()
		expect(await write.json()).toMatchObject({ error: 'rate_limited' })
		expect((await get(`/rooms/${PUBLIC}/scriptdata/me`, { as: PLAYER })).status).toBe(429)
		// Another account is unaffected.
		expect((await put(`/rooms/${PUBLIC}/scriptdata/me/k`, 1, { as: OTHER })).status).toBe(200)
		await clear()
	})
})

describe('playerdata size cap', () => {
	const putForm = async (roomId: number, data: string, as?: number) =>
		SELF.fetch(`${ORIGIN}/rooms/${roomId}/playerdata/me`, {
			method: 'PUT',
			headers: as === undefined ? {} : await bearer(as),
			body: new URLSearchParams({ data }),
		})
	const stored = async () =>
		(
			await env.DB.prepare(
				'SELECT length(data) AS n FROM playerdata WHERE room_id = ?1 AND player_id = ?2'
			)
				.bind(PUBLIC, PLAYER)
				.first<{ n: number }>()
		)?.n ?? null

	it('stores a blob of up to 1 MiB and answers the same bare { Data }', async () => {
		const small = 'CAVKGhoYChIKEPpVnzZ50iJLpI8BPCdUjjoaAhAAUggKAAoACgAKAA=='
		const res = await putForm(PUBLIC, small, PLAYER)
		expect(res.status).toBe(200)
		expect(await res.text()).toBe(JSON.stringify({ Data: small }))

		// Base64 with every character a urlencoded form triples (`+`, `/`, `=`).
		const limit = '+/=A'.repeat((1024 * 1024) / 4)
		const atLimit = await putForm(PUBLIC, limit, PLAYER)
		expect(atLimit.status).toBe(200)
		expect(((await atLimit.json()) as { Data: string }).Data).toBe(limit)
		expect(await stored()).toBe(1024 * 1024)
	})

	it('refuses a larger blob with a 413 and keeps what was stored', async () => {
		const before = await stored()
		const over = await putForm(PUBLIC, 'A'.repeat(1024 * 1024 + 1), PLAYER)
		expect(over.status).toBe(413)
		expect(await over.json()).toMatchObject({ error: 'too_large' })
		// Far over: refused on the declared length, before the body is read.
		const huge = await putForm(PUBLIC, 'A'.repeat(4 * 1024 * 1024), PLAYER)
		expect(huge.status).toBe(413)
		expect(await stored()).toBe(before)
		// The earlier answers still come first.
		expect((await putForm(PUBLIC, 'x')).status).toBe(401)
		expect((await putForm(999999, 'x', PLAYER)).status).toBe(404)
	})
})

describe('object scripts follow a copy and not a local build', () => {
	const KEY = 'roomunityasset/studio-builds/77/scripts.json'
	const scripts = [{ path: 'Root/Button', source: 'rf.log(1)' }]
	const scriptsOf = async (roomId: number) =>
		(
			(await (
				await SELF.fetch(`${ORIGIN}/rooms/${roomId}/scripts`, {
					headers: await bearer(OWNER, ['developer']),
				})
			).json()) as {
				subrooms: Array<{ subRoomId: number; scripts: unknown }>
			}
		).subrooms

	it('cloning a room or a subroom keeps its scripts', async () => {
		await seedRoom(7010, 1)
		await env.CDN_ASSETS.put(KEY, JSON.stringify({ version: 1, scripts }))
		await env.DB.prepare(
			"UPDATE subroom_save SET data = json_set(data, '$.RecFlareScripts', ?1) WHERE sub_room_id = 70101"
		)
			.bind(KEY)
			.run()
		expect(await scriptsOf(7010)).toEqual([{ subRoomId: 70101, scripts }])

		const clone = await cloneRoom(env.DB, 7010, 'ScriptDataClone', PLAYER)
		expect(clone).not.toBeNull()
		const cloned = await scriptsOf(Number(clone!.RoomId))
		expect(cloned).toHaveLength(1)
		expect(cloned[0]!.scripts).toEqual(scripts)
		expect(cloned[0]!.subRoomId).not.toBe(70101)

		const copy = await cloneSubRoom(env.DB, 7010, 70101, OWNER)
		expect(copy).not.toBeNull()
		expect(await scriptsOf(7010)).toEqual([
			{ subRoomId: 70101, scripts },
			{ subRoomId: Number(copy!.subRoom.SubRoomId), scripts },
		])
		// The key stays server-only on the copies.
		expect(JSON.stringify(clone)).not.toContain('RecFlareScripts')
		expect(JSON.stringify(copy)).not.toContain('RecFlareScripts')
	})

	it('a local build drops the scripts of the cloud build it replaces', async () => {
		const row = await env.DB.prepare(
			'SELECT sub_room_data_save_id AS id FROM subroom_save WHERE sub_room_id = 70101'
		).first<{ id: number }>()
		expect(
			await setSubRoomSaveUnityAssetId(
				env.DB,
				70101,
				row!.id,
				'bb111111-2222-4333-8444-555555555555'
			)
		).toBe(true)
		const after = await env.DB.prepare(
			"SELECT json_extract(data, '$.UnityAssetId') AS asset, json_type(data, '$.RecFlareScripts') AS scripts FROM subroom_save WHERE sub_room_data_save_id = ?1"
		)
			.bind(row!.id)
			.first<{ asset: string; scripts: string | null }>()
		expect(after).toEqual({ asset: 'bb111111-2222-4333-8444-555555555555', scripts: null })
		expect((await scriptsOf(7010)).map((s) => s.subRoomId)).not.toContain(70101)
	})
})
