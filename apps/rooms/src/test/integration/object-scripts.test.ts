import { adminSecretsStore, env, SELF } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'

import {
	AVATAR_STUDIO_SCHEMA,
	CURATED_LIST_SCHEMA_DDL,
	objectScriptsKey,
	PRESENCE_SCHEMA_DDL,
	RELATIONSHIP_SCHEMA_DDL,
	Role,
	ROOM_INSTANCE_SCHEMA_DDL,
	ROOM_INVITE_SCHEMA_DDL,
	ROOM_SCHEMA_DDL,
	seedRoomWithSubRooms,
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
async function bearer(sub: number): Promise<Record<string, string>> {
	const now = Math.floor(Date.now() / 1000)
	const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
		JSON.stringify({ sub: String(sub), exp: now + 3600 })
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

// Account 20 has custom scripting access; 21 lost it. Room 8001 built the scripted exports.
const AUTHOR = 20
const REVOKED = 21
const HOME = 8001
const AWAY = 8002
const DISABLED = 8003

const SCRIPTED = '11111111-1111-4111-8111-111111111111'
const SECOND = '22222222-2222-4222-8222-222222222222'
const FROM_REVOKED = '33333333-3333-4333-8333-333333333333'
const KILLED = '44444444-4444-4444-8444-444444444444'
const UNKNOWN = '55555555-5555-4555-8555-555555555555'

async function seedRoom(RoomId: number, extra: Record<string, unknown> = {}) {
	await seedRoomWithSubRooms(env.DB, {
		RoomId,
		Name: `ObjectScripts${RoomId}`,
		CreatorAccountId: AUTHOR,
		Accessibility: 1,
		Roles: [{ AccountId: AUTHOR, Role: Role.Creator, LastChangedByAccountId: null, InvitedRole: 0 }],
		SubRooms: [],
		...extra,
	})
}
async function seedScripts(id: string, author: number, disabled = 0) {
	const key = objectScriptsKey('900', id)
	await env.CDN_ASSETS.put(
		key,
		JSON.stringify({ version: 1, scripts: [{ path: 'Prefab/Child', source: `run('${id}')` }] })
	)
	await env.DB.prepare(
		'INSERT INTO studio_object_script (unity_asset_id,cloud_build_id,room_id,r2_key,created_by_account_id,created_at,disabled) VALUES (?,?,?,?,?,?,?)'
	)
		.bind(id, '900', HOME, key, author, 'now', disabled)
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
		CUSTOM_AVATAR_ITEM_SCHEMA_DDL,
		INVENTION_SCHEMA_DDL,
		AVATAR_STUDIO_SCHEMA,
		STUDIO_OBJECT_SCRIPT_SCHEMA_DDL,
	])
		for (const stmt of ddl) await env.DB.prepare(stmt).run()
	await env.DB.prepare(
		"INSERT INTO avatar_studio_access VALUES (?, 16, 'now', 'now'), (?, 15, 'now', 'now')"
	)
		.bind(AUTHOR, REVOKED)
		.run()
	await seedRoom(HOME)
	await seedRoom(AWAY)
	await seedRoom(DISABLED, { RecFlareScriptsDisabled: true })
	await seedScripts(SCRIPTED, AUTHOR)
	await seedScripts(SECOND, AUTHOR)
	await seedScripts(FROM_REVOKED, REVOKED)
	await seedScripts(KILLED, AUTHOR, 1)
})

const bulk = (body: unknown) =>
	SELF.fetch(`${ORIGIN}/unity_assets/scripts/bulk`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	})

describe('object scripts by export bundle', () => {
	it('serves only ids whose author keeps access and that staff did not switch off', async () => {
		const response = await bulk({
			ids: [SCRIPTED, FROM_REVOKED, KILLED, UNKNOWN, SECOND.toUpperCase(), 'not-an-id', 7, SCRIPTED],
			roomId: AWAY,
		})
		expect(response.status).toBe(200)
		expect(response.headers.get('Cache-Control')).toBe('public, max-age=300')
		expect(await response.json()).toEqual({
			version: 1,
			disabled: false,
			assets: [
				{ unityAssetId: SCRIPTED, scripts: [{ path: 'Prefab/Child', source: `run('${SCRIPTED}')` }] },
				{ unityAssetId: SECOND, scripts: [{ path: 'Prefab/Child', source: `run('${SECOND}')` }] },
			],
			more: [],
		})
	})

	it('revocation takes effect at the next request', async () => {
		await env.DB.prepare('UPDATE avatar_studio_access SET flags=0 WHERE account_id=?')
			.bind(AUTHOR)
			.run()
		try {
			expect(await (await bulk({ ids: [SCRIPTED] })).json()).toMatchObject({ assets: [] })
		} finally {
			await env.DB.prepare('UPDATE avatar_studio_access SET flags=16 WHERE account_id=?')
				.bind(AUTHOR)
				.run()
		}
		expect(await (await bulk({ ids: [SCRIPTED] })).json()).toMatchObject({
			assets: [{ unityAssetId: SCRIPTED }],
		})
	})

	it('honours the destination room switch, caps ids and refuses malformed bodies', async () => {
		expect(await (await bulk({ ids: [SCRIPTED], roomId: DISABLED })).json()).toEqual({
			version: 1,
			disabled: true,
			assets: [],
			more: [],
		})
		const many = Array.from(
			{ length: 51 },
			(_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
		)
		expect((await bulk({ ids: many })).status).toBe(400)
		expect((await bulk({ ids: many.slice(0, 50) })).status).toBe(200)
		expect((await bulk('not json')).status).toBe(400)
		expect((await bulk({ ids: 'x' })).status).toBe(400)
	})

	it('serves one export by GET', async () => {
		const one = await SELF.fetch(`${ORIGIN}/unity_assets/${SCRIPTED}/scripts?roomId=${AWAY}`)
		expect(await one.json()).toEqual({
			version: 1,
			disabled: false,
			scripts: [{ path: 'Prefab/Child', source: `run('${SCRIPTED}')` }],
		})
		const off = await SELF.fetch(`${ORIGIN}/unity_assets/${SCRIPTED}/scripts?roomId=${DISABLED}`)
		expect(await off.json()).toEqual({ version: 1, disabled: true, scripts: [] })
		const none = await SELF.fetch(`${ORIGIN}/unity_assets/${KILLED}/scripts`)
		expect(await none.json()).toEqual({ version: 1, disabled: false, scripts: [] })
	})
})

describe('room data written by scripts from elsewhere', () => {
	const write = async (roomId: number, origin?: string) =>
		SELF.fetch(`${ORIGIN}/rooms/${roomId}/scriptdata/room/k`, {
			method: 'PUT',
			headers: {
				...(await bearer(AUTHOR)),
				'Content-Type': 'application/json',
				...(origin ? { 'X-RecFlare-Script-Origin': origin } : {}),
			},
			body: '1',
		})

	it('lets a script built in this room write, and refuses one from another room or invention', async () => {
		expect((await write(HOME)).status).toBe(200)
		expect((await write(HOME, SCRIPTED)).status).toBe(200)
		const away = await write(AWAY, SCRIPTED)
		expect(away.status).toBe(403)
		expect(await away.json()).toMatchObject({ error: 'origin_forbidden' })
		expect((await write(AWAY, UNKNOWN)).status).toBe(403)
		expect((await write(AWAY, 'garbage')).status).toBe(403)
		// The player scope is the caller's own; an origin does not matter there.
		const me = await SELF.fetch(`${ORIGIN}/rooms/${AWAY}/scriptdata/me/k`, {
			method: 'PUT',
			headers: {
				...(await bearer(AUTHOR)),
				'Content-Type': 'application/json',
				'X-RecFlare-Script-Origin': SCRIPTED,
			},
			body: '1',
		})
		expect(me.status).toBe(200)
	})
})
