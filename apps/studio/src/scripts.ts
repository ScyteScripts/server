import type { Artifact, Job } from './cloud-builds'

/**
 * Object scripts: the cloud builder sends a room's JS object scripts as one extra
 * artifact on target 0 (Windows). It is a JSON document, not a UnityFS bundle:
 * `{"version":1,"scripts":[{"path":"Root/Child","source":"..."}]}`.
 * `path` is the scene-root-relative GameObject names joined with `/`. An entry collected
 * from an exported prefab may carry `asset`: the prefab's export id (the manifest's
 * `Exports[].e`, its Unity GUID dashed). Finish splits those into one document per export
 * bundle (`splitObjectScripts`); the room document keeps every entry, without `asset`.
 */
export const SCRIPTS_KIND = 'scripts'
export const SCRIPTS_MAX_BYTES = 256 * 1024
export const SCRIPTS_MAX_ENTRIES = 200
export const SCRIPTS_MAX_PATH = 512

export interface ScriptEntry {
	path: string
	source: string
}
export interface TaggedScriptEntry extends ScriptEntry {
	asset?: string
}
/** The form the builder writes `asset` in: a Unity GUID, dashed 8-4-4-4-12, lowercase. */
const EXPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export interface ScriptsDocument {
	version: 1
	scripts: ScriptEntry[]
}

/** Where a finished build's scripts document lives in the CDN bucket. */
export const scriptsKey = (buildId: string) =>
	`roomunityasset/studio-builds/${buildId}/scripts.json`

/** A scripts artifact belongs to a room build's own asset, on target 0 only. */
export function scriptsArtifactAllowed(job: Job, entry: Artifact) {
	return (
		job.kind !== 'avatar' &&
		entry.kind === SCRIPTS_KIND &&
		entry.unityAssetId === job.unityAssetId &&
		entry.target === 0 &&
		job.targets.includes(0) &&
		Number.isSafeInteger(entry.version) &&
		entry.version >= 0
	)
}

/**
 * Parse and validate a scripts document. Returns the normalized document (only the
 * contract's keys), or null when the bytes are not that shape.
 */
export function parseScriptsDocument(
	bytes: ArrayBuffer | Uint8Array
): (ScriptsDocument & { tagged: TaggedScriptEntry[] }) | null {
	if (bytes.byteLength > SCRIPTS_MAX_BYTES) return null
	let value: unknown
	try {
		value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
	} catch {
		return null
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
	const doc = value as Record<string, unknown>
	if (doc.version !== 1 || !Array.isArray(doc.scripts)) return null
	if (doc.scripts.length > SCRIPTS_MAX_ENTRIES) return null
	const scripts: ScriptEntry[] = []
	const tagged: TaggedScriptEntry[] = []
	for (const item of doc.scripts) {
		if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
		const { path, source, asset } = item as Record<string, unknown>
		if (typeof path !== 'string' || !path || path.length > SCRIPTS_MAX_PATH) return null
		if (typeof source !== 'string') return null
		if (asset !== undefined && (typeof asset !== 'string' || !EXPORT_ID.test(asset))) return null
		scripts.push({ path, source })
		if (typeof asset === 'string') tagged.push({ path, source, asset })
	}
	return { version: 1, scripts, tagged }
}

/**
 * The per-export documents of a build: each tagged entry under the bundle id (`u`) the job
 * minted for its prefab export id (`e`). Null when an entry names an export the job does
 * not have: the builder only tags prefabs it was asked to export, so that is a bad build.
 */
export function splitObjectScripts(
	tagged: TaggedScriptEntry[],
	exports: Array<{ e: string; u: string }>
): Map<string, ScriptsDocument> | null {
	const byExport = new Map(exports.map((item) => [item.e.toLowerCase(), item.u]))
	const documents = new Map<string, ScriptsDocument>()
	for (const { path, source, asset } of tagged) {
		const u = byExport.get(asset!)
		if (!u) return null
		const doc = documents.get(u) ?? { version: 1 as const, scripts: [] }
		doc.scripts.push({ path, source })
		documents.set(u, doc)
	}
	return documents
}
