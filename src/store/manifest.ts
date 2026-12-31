/**
 * v4 manifest codec: meta/manifest parsing, structural validation and
 * serialization for the per-session checkpoint store.
 *
 * Numeric bounds mirror the former Rust core (`parse_meta` /
 * `parse_checkpoint` / `parse_file_state`): positive safe integers for
 * versions, finite non-negative times, mode within `0o7777`, and `size`
 * present exactly when `blob` is non-null. No cross-language JS-semantics
 * mirroring is needed on the TS side.
 *
 * @module dsh-rewind/store/manifest
 */

import type { Checkpoint, FileState } from './contract.ts'

/** Current on-disk store format version. */
export const CURRENT_STORE_VERSION = 4

/** `meta.json` contents. */
export interface StoreMeta {
  readonly store: number
  readonly sessionFormat: number
}

/** `manifest.json` contents: every retained checkpoint, in order. */
export interface Manifest {
  readonly store: 4
  readonly checkpoints: Checkpoint[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safePositiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function safeNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Absolute-path check following Node's platform rules (port of the Rust
 * core's `is_absolute_path`): on Windows a leading slash/backslash or a
 * drive letter followed by a separator counts; drive-relative `C:foo`
 * does not. Elsewhere only a leading `/` counts.
 */
export function isAbsolutePathString(path: string): boolean {
  if (process.platform === 'win32') {
    if (path.length === 0) return false
    const first = path.charCodeAt(0)
    if (first === 0x2f || first === 0x5c) return true // '/' or '\'
    if (path.length <= 2) return false
    const drive = path.charCodeAt(0)
    const isAlpha = (drive >= 0x41 && drive <= 0x5a) || (drive >= 0x61 && drive <= 0x7a)
    const sep = path.charCodeAt(2)
    return isAlpha && path.charCodeAt(1) === 0x3a && (sep === 0x2f || sep === 0x5c)
  }
  return path.startsWith('/')
}

const BLOB_NAME_RE = /^[0-9a-f]{64}$/

/** Parse and validate a `meta.json` value; null when structurally invalid. */
export function parseMeta(raw: unknown): StoreMeta | null {
  if (!isRecord(raw)) return null
  const store = safePositiveInteger(raw.store)
  const sessionFormat = safePositiveInteger(raw.sessionFormat)
  if (store === null || sessionFormat === null) return null
  return { store, sessionFormat }
}

/** Serialize `meta.json`. */
export function serializeMeta(meta: StoreMeta): string {
  return JSON.stringify({ store: meta.store, sessionFormat: meta.sessionFormat })
}

/** Parse the store-root ownership marker (`store-owned.json`); null when invalid. */
export function parseRootMarker(raw: unknown): number | null {
  if (!isRecord(raw)) return null
  return safePositiveInteger(raw.store)
}

/** Serialize the store-root ownership marker. */
export function serializeRootMarker(store: number): string {
  return JSON.stringify({ store })
}

function parseFileState(raw: unknown): FileState | null {
  if (!isRecord(raw)) return null
  const v = safePositiveInteger(raw.v)
  if (v === null) return null
  let blob: string | null
  if (raw.blob === null) {
    blob = null
  } else if (typeof raw.blob === 'string' && BLOB_NAME_RE.test(raw.blob)) {
    blob = raw.blob
  } else {
    return null
  }
  let size: number | undefined
  if (blob === null) {
    if ('size' in raw) return null
  } else {
    const parsed = safeNonNegativeInteger(raw.size)
    if (parsed === null) return null
    size = parsed
  }
  let mode: number | undefined
  if ('mode' in raw && raw.mode !== undefined) {
    const parsed = safeNonNegativeInteger(raw.mode)
    if (parsed === null || parsed > 0o7777) return null
    mode = parsed
  }
  let parent: string | undefined
  if ('parent' in raw && raw.parent !== undefined) {
    if (typeof raw.parent !== 'string' || raw.parent.length === 0) return null
    parent = raw.parent
  }
  let mtimeMs: number | undefined
  if ('mtimeMs' in raw && raw.mtimeMs !== undefined) {
    const parsed = finiteNumber(raw.mtimeMs)
    if (parsed === null || parsed < 0) return null
    mtimeMs = parsed
  }
  return {
    v,
    blob,
    ...(size === undefined ? {} : { size }),
    ...(mode === undefined ? {} : { mode }),
    ...(parent === undefined ? {} : { parent }),
    ...(mtimeMs === undefined ? {} : { mtimeMs }),
  }
}

function parseCheckpoint(raw: unknown): Checkpoint | null {
  if (!isRecord(raw)) return null
  if (typeof raw.messageId !== 'string' || raw.messageId.length === 0) return null
  const time = finiteNumber(raw.time)
  if (time === null || time < 0) return null
  if (!isRecord(raw.files)) return null
  const files: Record<string, FileState> = {}
  for (const [path, value] of Object.entries(raw.files)) {
    if (!isAbsolutePathString(path)) return null
    const state = parseFileState(value)
    if (state === null) return null
    files[path] = state
  }
  return { messageId: raw.messageId, time, files }
}

/** Parse and validate a `manifest.json` value; null when structurally invalid. */
export function parseManifest(raw: unknown): Manifest | null {
  if (!isRecord(raw)) return null
  if (raw.store !== CURRENT_STORE_VERSION) return null
  if (!Array.isArray(raw.checkpoints)) return null
  const checkpoints: Checkpoint[] = []
  for (const entry of raw.checkpoints) {
    const checkpoint = parseCheckpoint(entry)
    if (checkpoint === null) return null
    checkpoints.push(checkpoint)
  }
  return { store: CURRENT_STORE_VERSION, checkpoints }
}

/** Result of lenient manifest parsing: accepted checkpoints plus quarantine stats. */
export interface ManifestParseResult {
  readonly manifest: Manifest | null
  readonly rejectedCheckpoints: number
  /** Blob names harvested from rejected entries, kept out of GC. */
  readonly rejectedBlobHashes: readonly string[]
}

function harvestBlobHashes(raw: unknown): string[] {
  if (!isRecord(raw) || !isRecord(raw.files)) return []
  const hashes: string[] = []
  for (const value of Object.values(raw.files)) {
    if (isRecord(value) && typeof value.blob === 'string' && BLOB_NAME_RE.test(value.blob)) {
      hashes.push(value.blob)
    }
  }
  return hashes
}

/**
 * Lenient `manifest.json` parse: structurally invalid checkpoints are
 * quarantined (skipped and counted) instead of failing the whole table.
 * A wholly unusable top level (non-record, wrong store version, non-array
 * checkpoints) still yields `manifest: null` for wholesale handling.
 */
export function parseManifestLenient(raw: unknown): ManifestParseResult {
  const empty = { rejectedCheckpoints: 0, rejectedBlobHashes: [] as readonly string[] }
  if (!isRecord(raw)) return { manifest: null, ...empty }
  if (raw.store !== CURRENT_STORE_VERSION) return { manifest: null, ...empty }
  if (!Array.isArray(raw.checkpoints)) return { manifest: null, ...empty }
  const checkpoints: Checkpoint[] = []
  const rejectedBlobHashes: string[] = []
  let rejectedCheckpoints = 0
  for (const entry of raw.checkpoints) {
    const checkpoint = parseCheckpoint(entry)
    if (checkpoint === null) {
      rejectedCheckpoints += 1
      rejectedBlobHashes.push(...harvestBlobHashes(entry))
      continue
    }
    checkpoints.push(checkpoint)
  }
  return {
    manifest: { store: CURRENT_STORE_VERSION, checkpoints },
    rejectedCheckpoints,
    rejectedBlobHashes,
  }
}

/** Serialize `manifest.json`. Undefined optional fields are omitted. */
export function serializeManifest(manifest: Manifest): string {
  return JSON.stringify({
    store: CURRENT_STORE_VERSION,
    checkpoints: manifest.checkpoints.map(checkpoint => ({
      messageId: checkpoint.messageId,
      time: checkpoint.time,
      files: checkpoint.files,
    })),
  })
}

/**
 * Sanitize an id for use as a file/directory name: every UTF-16 code unit
 * that is not `[A-Za-z0-9._-]` becomes `_` (never deleted), matching the
 * former Rust core so on-disk names stay the same.
 */
export function safeFileId(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i)
    if (unit <= 0x7f) {
      const ch = String.fromCharCode(unit)
      const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '.' || ch === '_' || ch === '-'
      out += ok ? ch : '_'
    } else {
      out += '_'
    }
  }
  return out
}

/** Sanitize a session id for use as a directory name; empty/`.`/`..` fall back to `session`. */
export function safeSessionId(value: string): string {
  const safe = safeFileId(value)
  return safe.length === 0 || safe === '.' || safe === '..' ? 'session' : safe
}

/** Session-relative blob path pieces for a sha256 hex name: `blobs/<aa>/<hash>`. */
export function blobRelPath(hash: string): string {
  return `blobs/${hash.slice(0, 2)}/${hash}`
}
