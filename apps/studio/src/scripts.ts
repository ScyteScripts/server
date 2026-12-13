import type { Artifact, Job } from './cloud-builds'

/**
 * Object scripts: the cloud builder sends a room's JS object scripts as one extra
 * artifact on target 0 (Windows). It is a JSON document, not a UnityFS bundle:
 * `{"version":1,"scripts":[{"path":"Root/Child","source":"..."}]}`.
 * `path` is the scene-root-relative GameObject names joined with `/`.
 */
export const SCRIPTS_KIND = 'scripts'
export const SCRIPTS_MAX_BYTES = 256 * 1024
export const SCRIPTS_MAX_ENTRIES = 200
export const SCRIPTS_MAX_PATH = 512

export interface ScriptEntry {
	path: string
	source: string
}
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
export function parseScriptsDocument(bytes: ArrayBuffer | Uint8Array): ScriptsDocument | null {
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
	for (const item of doc.scripts) {
		if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
		const { path, source } = item as Record<string, unknown>
		if (typeof path !== 'string' || !path || path.length > SCRIPTS_MAX_PATH) return null
		if (typeof source !== 'string') return null
		scripts.push({ path, source })
	}
	return { version: 1, scripts }
}
