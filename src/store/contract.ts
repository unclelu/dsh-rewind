/**
 * Store contract shared by the host-facing facade and the implementations.
 *
 * Everything here is plain data and stable warning/error vocabulary; it carries
 * no I/O, host types or storage policy.
 *
 * @module dsh-rewind/store/contract
 */

/** A regular file larger than this is not versioned (`<= 0` disables the cap). */
export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024

/** Stable machine code for an unsupported (newer) store version. */
export const STORE_VERSION_UNSUPPORTED = 'store-version-unsupported'

/** Thrown when a store is newer than this build understands. */
export class UnknownStoreVersionError extends Error {
  readonly code = STORE_VERSION_UNSUPPORTED

  constructor(
    /** The version found on disk. */
    readonly version: number,
    /** Where it was found. */
    readonly source: string,
  ) {
    super(`checkpoint store version ${version} is newer than this plugin understands (${source})`)
    this.name = 'UnknownStoreVersionError'
  }
}

/** The fields the host relies on for an unsupported store version. */
export interface UnknownStoreVersionFailure {
  readonly code: typeof STORE_VERSION_UNSUPPORTED
  readonly version: number
  readonly source: string
}

/** Stable machine code for a refused store root. */
export const STORE_REFUSED = 'store-refused'

/** Thrown when the store root itself is refused (unreadable or newer root marker). */
export class StoreRefusedError extends Error {
  readonly code = STORE_REFUSED

  constructor() {
    super('checkpoint store root is refused')
    this.name = 'StoreRefusedError'
  }
}

/** Whether a value is the store's refused-root failure. */
export function isStoreRefusedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return (error as { code?: unknown }).code === STORE_REFUSED
}

/** Stable machine code for a sanitized store I/O failure. */
export const STORE_IO = 'store-io'

/**
 * Sanitized replacement for uncoded store failures: the facade throws this
 * instead of leaking raw system error text (paths, `ENOENT`, …) to callers.
 */
export class StoreIoError extends Error {
  readonly code = STORE_IO

  constructor() {
    super('checkpoint store operation failed')
    this.name = 'StoreIoError'
  }
}

/** Whether a value is the store's sanitized I/O failure. */
export function isStoreIoError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return (error as { code?: unknown }).code === STORE_IO
}

/** Whether a value is the store's unsupported-version failure. */
export function isUnknownStoreVersionError(error: unknown): error is UnknownStoreVersionFailure {
  if (typeof error !== 'object' || error === null) return false
  const record = error as Record<string, unknown>
  return record.code === STORE_VERSION_UNSUPPORTED
    && typeof record.version === 'number'
    && typeof record.source === 'string'
}

/** One path's state at a checkpoint. */
export interface FileState {
  /** Per-path version, monotonic and never reused, including `null` states. */
  readonly v: number
  /** Content-addressed blob name (64-char lowercase sha256 hex), or `null` when the file did not exist. */
  readonly blob: string | null
  /** Content size; present exactly when `blob` is non-null. */
  readonly size?: number
  /** Captured permission bits (`mode & 0o7777`). */
  readonly mode?: number
  /** Parent-directory realpath captured at capture time (location pin). */
  readonly parent?: string
  /** Live file mtime (epoch ms) at capture time; drives the stat fast path. */
  readonly mtimeMs?: number
}

/** One user message's dense file-state manifest entry (v4 manifest item). */
export interface Checkpoint {
  readonly messageId: string
  /** Monotonic epoch-ms order key. */
  readonly time: number
  readonly files: Record<string, FileState>
}

/** Why a path was skipped rather than restored or deleted. */
export type SkipReason = 'oversized' | 'unsafe' | 'parent' | 'missing'

/** One path the restore left alone. */
export interface SkippedPath {
  readonly path: string
  readonly reason: SkipReason
}

/** Per-file impact shown in the preview. */
export interface FileImpact {
  readonly path: string
  readonly action: 'restore' | 'delete'
}

/** Stable machine code for one path's restore failure. */
export type FailedCode = 'blob-corrupt' | 'blob-missing' | 'oversized' | 'io'

/** One path the restore tried and failed, with a sanitized message. */
export interface FailedPath {
  readonly path: string
  readonly code: FailedCode
  readonly message: string
}

/** Result of one restore pass; `noCheckpoint` means no file operation ran. */
export interface RestoreOutcome {
  readonly restored: string[]
  readonly deleted: string[]
  readonly skipped: SkippedPath[]
  readonly failed: FailedPath[]
  readonly noCheckpoint: boolean
}

/** Result of a stale-session sweep. */
export interface PruneStaleReport {
  readonly scanned: number
  readonly deleted: number
  readonly freedBytes: number
  readonly kept: number
  readonly remainingBytes: number
  readonly skippedActive: number
  /** Stale candidates left in place by the ownership gate. */
  readonly skippedForeign: number
  /** Candidates whose removal failed; the sweep continued past them. */
  readonly failed: number
  /** True when the caller's signal stopped the sweep early. */
  readonly aborted: boolean
  readonly dryRun: boolean
}

/** Stable warning codes; the host shell turns them into log text. */
export type StoreWarningCode =
  | 'legacy-data-ignored'
  | 'meta-missing'
  | 'meta-corrupt'
  | 'store-too-new'
  | 'store-format-unsupported'
  | 'session-format-mismatch'
  | 'checkpoint-corrupt'
  | 'probe-failed'
  | 'no-location-pin'
  | 'copy-failed'
  | 'remove-failed'
  | 'session-dir-link'
  | 'checkpoint-quarantined'
  | 'store-refused'

/** One store warning: a stable code plus the raw subject/detail it refers to. */
export interface StoreWarning {
  readonly code: StoreWarningCode
  /** The path, file name or session id the warning refers to. */
  readonly subject: string
  /** Diagnostic value (codes and numbers only, never paths); never localized. */
  readonly detail?: string
}

/** The session facts loading needs; kept structural so the store stays host-free. */
export interface StoreSession {
  readonly id: string
  /** DSH session format (`session.header.version`). */
  readonly version: number
  /** Every `user/message` id currently in the session log. */
  readonly messageIds: readonly string[]
}

/** Options for the checkpoint store. */
export interface SnapshotStoreOptions {
  /** Per-file cap in bytes; `<= 0` disables it. */
  readonly maxFileBytes?: number
  /** Sync manifest commit points before rename (default `true`). */
  readonly fsyncCommits?: boolean
}
