/**
 * Pure-TypeScript checkpoint store engine (v4 on-disk layout).
 *
 * Ported behavior-for-behavior from the former Rust core (`native/store`):
 * per-session serialized operations, the version gate in `loadSession`, and
 * GC of unreferenced blobs on load. On-disk layout per session directory:
 * `meta.json`, `manifest.json`, `blobs/<aa>/<sha256>`, `staging/<token>`.
 *
 * @module dsh-rewind/store/store
 */

import { randomUUID } from 'node:crypto'
import { lstat, readdir, rename, stat } from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_MAX_FILE_BYTES,
  UnknownStoreVersionError,
  type Checkpoint,
  type FileImpact,
  type FileState,
  type PruneStaleReport,
  type RestoreOutcome,
  type SkippedPath,
  type SnapshotStoreOptions,
  type StoreSession,
  type StoreWarning,
  type StoreWarningCode,
} from './contract.ts'
import {
  CURRENT_STORE_VERSION,
  parseManifest,
  parseMeta,
  safeFileId,
  safeSessionId,
  serializeManifest,
  serializeMeta,
  type Manifest,
} from './manifest.ts'
import {
  atomicWriteJson,
  chmodBestEffort,
  compareUtf8,
  copyWithHash,
  copyExclusive,
  dirSizeAndLastActive,
  ensureDir,
  hashFile,
  isUnsafeTarget,
  isTrackableFile,
  locationPin,
  modeOf,
  parentStillMatches,
  OverCapError,
  readTextIfExists,
  removeFileForce,
  removePathForce,
} from './fs.ts'

const META_FILE = 'meta.json'
const MANIFEST_FILE = 'manifest.json'
const BLOBS_DIR = 'blobs'
const STAGING_DIR = 'staging'
const RETAINED_CHECKPOINTS = 100

/** Names that mark v4 (or v3) storage traces when meta.json is missing. */
const STORAGE_TRACE_NAMES: ReadonlySet<string> = new Set([
  MANIFEST_FILE,
  BLOBS_DIR,
  STAGING_DIR,
  'checkpoints',
  'versions',
])

/** Entries removed by the discard branches (legacy members are never touched). */
const DISCARD_NAMES: readonly string[] = [
  META_FILE,
  MANIFEST_FILE,
  BLOBS_DIR,
  STAGING_DIR,
  'checkpoints',
  'versions',
]

/** Entries removed by the manifest-corrupt branch (meta stays). */
const MANIFEST_DISCARD_NAMES: readonly string[] = [MANIFEST_FILE, BLOBS_DIR, STAGING_DIR]

/** One staged first-touch capture; several tokens may reference one capture. */
interface StagedCapture {
  readonly path: string
  readonly checkpointRef: Checkpoint
  readonly hash: string | null
  readonly stagingFile: string | null
  refs: number
  readonly size?: number
  readonly mode?: number
  readonly parent?: string
  readonly mtimeMs?: number
}

interface SessionState {
  order: Checkpoint[]
  current: Checkpoint | null
  unavailableVersion: { readonly version: number; readonly source: string } | null
  lastTime: number
  staged: Map<string, StagedCapture>
  stageSeq: number
  nextVersionByPath: Map<string, number>
  loaded: boolean
}

/** One planned file operation (restore a blob, or delete a live file). */
interface PlannedAction {
  readonly path: string
  readonly kind: 'restore' | 'delete'
  readonly row: FileState
}

/** The outcome of planning a rewind to one checkpoint. */
interface RestorePlan {
  readonly actions: PlannedAction[]
  readonly skipped: SkippedPath[]
  readonly failed: { readonly path: string; readonly message: string }[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

function warning(code: StoreWarningCode, subject: string, detail?: string): StoreWarning {
  return detail === undefined ? { code, subject } : { code, subject, detail }
}

/** Legacy (pre-v3) layout members the loader warns about once per session. */
function hasLegacyMembers(names: readonly string[]): boolean {
  return names.some(name =>
    (name.length > 0 && [...name].every(ch => ch >= '0' && ch <= '9'))
    || name === 'store'
    || name === 'format'
    || name === 'rescue'
    || name === '.pending'
    || name.startsWith('journal-')
    || name.startsWith('restore-journal-'))
}

function sequenceOf(checkpoints: readonly Checkpoint[]): string {
  return checkpoints.map(checkpoint => `${checkpoint.time}:${checkpoint.messageId}`).join('\n')
}

/** Internal: the session directory itself is a symbolic link; refuse the session. */
class LinkedSessionDirError extends Error {
  constructor(readonly dir: string) {
    super(`session directory is a symbolic link: ${dir}`)
    this.name = 'LinkedSessionDirError'
  }
}

export class SnapshotStore {
  private readonly root: string
  private readonly maxFileBytes: number
  private readonly sessions = new Map<string, SessionState>()
  private readonly chains = new Map<string, Promise<void>>()
  private readonly legacyWarned = new Set<string>()
  private blobTempSeq = 0
  private readonly instanceTag = randomUUID().slice(0, 8)

  constructor(root: string, opts?: SnapshotStoreOptions) {
    this.root = root
    this.maxFileBytes = opts?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  }

  isLoaded(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.loaded ?? false
  }

  async exists(path: string): Promise<boolean> {
    try {
      await stat(path)
      return true
    } catch (error) {
      if (isEnoent(error)) return false
      throw error
    }
  }

  async readStoreVersion(sessionId: string): Promise<number | null> {
    try {
      const raw = await readTextIfExists(join(this.sessionDir(sessionId), META_FILE))
      if (raw === null) return null
      let value: unknown
      try {
        value = JSON.parse(raw) as unknown
      } catch {
        return null
      }
      return parseMeta(value)?.store ?? null
    } catch {
      return null
    }
  }

  async loadSession(
    session: StoreSession,
    opts?: { readonly force?: boolean },
  ): Promise<{ warnings: StoreWarning[] }> {
    try {
      return await this.runExclusive(session.id, async () => {
        const state = this.getOrCreateState(session.id)
        if (state.loaded && opts?.force !== true) {
          return { warnings: [] }
        }
        state.loaded = false
        this.resetState(state)
        const warnings: StoreWarning[] = []
        await this.loadLocked(session, state, warnings)
        state.loaded = true
        return { warnings }
      })
    } catch (error) {
      if (error instanceof LinkedSessionDirError) {
        return { warnings: [warning('session-dir-link', session.id)] }
      }
      throw error
    }
  }

  // --- Checkpoint creation and first-touch capture -------------------------

  async createCheckpoints(
    sessionId: string,
    sessionVersion: number,
    messageIds: readonly string[],
  ): Promise<{ warnings: StoreWarning[] }> {
    if (messageIds.length === 0) return { warnings: [] }
    return this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      this.assertUsable(state, sessionId)
      state.current = null
      const snapshotOrder = [...state.order]
      const snapshotLastTime = state.lastTime
      const snapshotNextVersions = new Map(state.nextVersionByPath)
      const warnings: StoreWarning[] = []
      try {
        const previous = state.order[state.order.length - 1] ?? null
        const files = previous !== null
          ? await this.scanFiles(sessionId, state, previous.files, warnings)
          : {}
        await this.ensureMeta(sessionId, sessionVersion)
        const known = new Set(state.order.map(checkpoint => checkpoint.messageId))
        const created: Checkpoint[] = []
        let lastTime = state.lastTime
        for (const messageId of messageIds) {
          if (known.has(messageId)) continue
          known.add(messageId)
          const time = Math.max(Date.now(), lastTime + 1)
          lastTime = time
          created.push({ messageId, time, files: { ...files } })
        }
        const combined = [...state.order, ...created]
        const trimmed = combined.length > RETAINED_CHECKPOINTS
          ? combined.slice(combined.length - RETAINED_CHECKPOINTS)
          : combined
        await this.persistManifest(sessionId, trimmed)
        state.order = trimmed
        state.lastTime = lastTime
        state.current = created[created.length - 1] ?? null
        try {
          warnings.push(...await this.gc(sessionId, state))
        } catch (error) {
          warnings.push(warning('gc-failed', sessionId, errorMessage(error)))
        }
        return { warnings }
      } catch (error) {
        state.order = snapshotOrder
        state.lastTime = snapshotLastTime
        state.nextVersionByPath = snapshotNextVersions
        state.current = null
        throw error
      }
    })
  }

  async captureFirstTouch(
    sessionId: string,
    path: string,
  ): Promise<{ recorded: boolean; warnings: StoreWarning[] }> {
    return this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      this.assertUsable(state, sessionId)
      const staged = await this.stageLocked(sessionId, state, path)
      if (staged.token === null) return { recorded: false, warnings: staged.warnings }
      const committed = await this.commitLocked(sessionId, state, staged.token)
      return { recorded: committed.recorded, warnings: [...staged.warnings, ...committed.warnings] }
    })
  }

  async stageFirstTouch(
    sessionId: string,
    path: string,
  ): Promise<{ staged: boolean; token: string | null; warnings: StoreWarning[] }> {
    return this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      this.assertUsable(state, sessionId)
      return this.stageLocked(sessionId, state, path)
    })
  }

  async commitFirstTouch(
    sessionId: string,
    token: string,
  ): Promise<{ recorded: boolean; warnings: StoreWarning[] }> {
    return this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      this.assertUsable(state, sessionId)
      return this.commitLocked(sessionId, state, token)
    })
  }

  async discardFirstTouch(sessionId: string, token: string): Promise<void> {
    await this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      const capture = state.staged.get(token)
      if (capture === undefined) return
      state.staged.delete(token)
      capture.refs--
      if (capture.refs === 0) await this.releaseCapture(sessionId, state, capture)
    })
  }

  async abandonCurrent(sessionId: string): Promise<void> {
    await this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      state.current = null
      if (state.staged.size === 0) return
      const captures = [...new Set(state.staged.values())]
      state.staged.clear()
      for (const capture of captures) {
        capture.refs = 0
        await this.releaseCapture(sessionId, state, capture)
      }
    })
  }

  // --- Preview and restore ---------------------------------------------------

  async preview(sessionId: string, _messageId: string): Promise<{
    readonly files: readonly FileImpact[]
    readonly skipped: readonly SkippedPath[]
    readonly noCheckpoint: boolean
  }> {
    return this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      this.assertUsable(state, sessionId)
      const targetIndex = state.order.findIndex(cp => cp.messageId === _messageId)
      if (targetIndex === -1) return { files: [], skipped: [], noCheckpoint: true }
      const plan = await this.planLocked(sessionId, state, targetIndex)
      return {
        files: plan.actions.map(action => ({ path: action.path, action: action.kind })),
        skipped: plan.skipped,
        noCheckpoint: false,
      }
    })
  }

  async restoreAfter(sessionId: string, messageId: string): Promise<RestoreOutcome> {
    return this.runExclusive(sessionId, async () => {
      const state = this.getOrCreateState(sessionId)
      this.assertUsable(state, sessionId)
      const targetIndex = state.order.findIndex(cp => cp.messageId === messageId)
      if (targetIndex === -1) {
        return { restored: [], deleted: [], skipped: [], failed: [], noCheckpoint: true }
      }
      const plan = await this.planLocked(sessionId, state, targetIndex)
      const restored: string[] = []
      const deleted: string[] = []
      const skipped: SkippedPath[] = [...plan.skipped]
      const failed: { path: string; message: string }[] = [...plan.failed]
      for (const action of plan.actions) {
        const { path, row } = action
        if (!await parentStillMatches(path, row.parent)) {
          skipped.push({ path, reason: 'parent' })
          continue
        }
        if (await isUnsafeTarget(path)) {
          skipped.push({ path, reason: 'unsafe' })
          continue
        }
        try {
          if (action.kind === 'delete') {
            await removeFileForce(path)
            deleted.push(path)
          } else {
            await this.applyRestore(sessionId, path, row)
            restored.push(path)
          }
        } catch (error) {
          failed.push({ path, message: errorMessage(error) })
        }
      }
      // Plan-level entries arrive sorted; execution-time appends above do
      // not, so re-sort both lists into the contract's path order.
      skipped.sort((a, b) => compareUtf8(a.path, b.path))
      failed.sort((a, b) => compareUtf8(a.path, b.path))
      return { restored, deleted, skipped, failed, noCheckpoint: false }
    })
  }

  // --- Stale-session sweep (own global chain; spec accepts the race with
  // per-session operations in flight on other chains) ------------------------

  private pruneChain: Promise<void> = Promise.resolve()

  async pruneStale(opts: {
    readonly keepActiveId?: string
    readonly maxAgeDays: number
    readonly dryRun?: boolean
  }): Promise<PruneStaleReport> {
    if (!Number.isFinite(opts.maxAgeDays) || opts.maxAgeDays <= 0) {
      throw new RangeError(`maxAgeDays must be finite and positive, got ${opts.maxAgeDays}`)
    }
    const run = this.pruneChain.then(() => this.pruneLocked(opts.keepActiveId, opts.maxAgeDays, opts.dryRun === true))
    this.pruneChain = run.then(() => undefined, () => undefined)
    return run
  }

  private async pruneLocked(keepActiveId: string | undefined, maxAgeDays: number, dryRun: boolean): Promise<PruneStaleReport> {
    const cutoff = Date.now() - maxAgeDays * 86_400_000
    const keepName = keepActiveId === undefined ? null : safeSessionId(keepActiveId)
    let names: string[]
    try {
      names = await readdir(this.root)
    } catch (error) {
      if (isEnoent(error)) {
        return { scanned: 0, deleted: 0, freedBytes: 0, kept: 0, remainingBytes: 0, skippedActive: 0, dryRun }
      }
      throw error
    }
    let scanned = 0
    let deleted = 0
    let freedBytes = 0
    let kept = 0
    let remainingBytes = 0
    let skippedActive = 0
    for (const name of names) {
      if (name.endsWith('.tmp')) continue
      const dir = join(this.root, name)
      let stats: Stats
      try {
        stats = await lstat(dir)
      } catch {
        continue
      }
      if (!stats.isDirectory()) continue
      scanned++
      const { size, lastActiveMs } = await dirSizeAndLastActive(dir)
      if (keepName !== null && name === keepName) {
        skippedActive++
        remainingBytes += size
        continue
      }
      if (lastActiveMs < cutoff) {
        deleted++
        freedBytes += size
        if (!dryRun) await removePathForce(dir, true)
      } else {
        kept++
        remainingBytes += size
      }
    }
    if (!dryRun) await this.forgetMissingSessions()
    return { scanned, deleted, freedBytes, kept, remainingBytes, skippedActive, dryRun }
  }

  /** Drop in-memory state for sessions whose directory vanished (swept above). */
  private async forgetMissingSessions(): Promise<void> {
    for (const [sessionId, state] of [...this.sessions]) {
      try {
        await lstat(this.sessionDir(sessionId))
      } catch (error) {
        if (!isEnoent(error)) continue
        state.loaded = false
        state.order = []
        state.current = null
        state.unavailableVersion = null
        state.lastTime = 0
        state.staged.clear()
        state.nextVersionByPath.clear()
        this.sessions.delete(sessionId)
      }
    }
  }

  // --- Internal machinery ---------------------------------------------------

  private sessionDir(sessionId: string): string {
    return join(this.root, safeSessionId(sessionId))
  }

  private getOrCreateState(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = {
        order: [],
        current: null,
        unavailableVersion: null,
        lastTime: 0,
        staged: new Map(),
        stageSeq: 0,
        nextVersionByPath: new Map(),
        loaded: false,
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  /** Whether the session directory itself is a symbolic link (or junction). */
  private async sessionDirIsLink(sessionId: string): Promise<boolean> {
    try {
      return (await lstat(this.sessionDir(sessionId))).isSymbolicLink()
    } catch {
      return false
    }
  }

  /**
   * Serialize per-session operations on a promise chain; rejections reach the
   * caller. A session directory that is a symbolic link is refused before
   * the operation runs, so no code path reads, writes or deletes through a
   * link planted at `<root>/<sessionId>`.
   */
  private runExclusive<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(sessionId) ?? Promise.resolve()
    const run = previous.then(async () => {
      if (await this.sessionDirIsLink(sessionId)) {
        throw new LinkedSessionDirError(this.sessionDir(sessionId))
      }
      return fn()
    })
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(sessionId, tail)
    void tail.then(() => {
      if (this.chains.get(sessionId) === tail) this.chains.delete(sessionId)
    })
    return run
  }

  private resetState(state: SessionState): void {
    state.order = []
    state.current = null
    state.unavailableVersion = null
    state.lastTime = 0
    state.staged.clear()
    state.nextVersionByPath.clear()
    // stageSeq deliberately survives reloads (tokens stay monotonic).
  }

  private assertUsable(state: SessionState, sessionId: string): void {
    if (!state.loaded) {
      throw new Error(`checkpoint store for ${sessionId} is not loaded`)
    }
    if (state.unavailableVersion !== null) {
      throw new UnknownStoreVersionError(state.unavailableVersion.version, state.unavailableVersion.source)
    }
  }

  private async loadLocked(
    session: StoreSession,
    state: SessionState,
    warnings: StoreWarning[],
  ): Promise<void> {
    const sessionId = session.id
    const dir = this.sessionDir(sessionId)
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (error) {
      if (isEnoent(error)) return
      throw error
    }

    if (hasLegacyMembers(names) && !this.legacyWarned.has(sessionId)) {
      this.legacyWarned.add(sessionId)
      warnings.push(warning('legacy-data-ignored', sessionId))
    }

    const metaPath = join(dir, META_FILE)
    const rawMeta = await readTextIfExists(metaPath)
    if (rawMeta === null) {
      if (names.some(name => STORAGE_TRACE_NAMES.has(name))) {
        warnings.push(warning('meta-missing', sessionId))
        await this.discardStorage(sessionId, DISCARD_NAMES)
      }
      return
    }

    let metaValue: unknown
    try {
      metaValue = JSON.parse(rawMeta) as unknown
    } catch {
      warnings.push(warning('meta-corrupt', sessionId))
      await this.discardStorage(sessionId, DISCARD_NAMES)
      return
    }
    const meta = parseMeta(metaValue)
    if (meta === null) {
      warnings.push(warning('meta-corrupt', sessionId))
      await this.discardStorage(sessionId, DISCARD_NAMES)
      return
    }
    if (meta.store > CURRENT_STORE_VERSION) {
      const message = `checkpoint store version ${meta.store} is newer than this plugin understands (${metaPath})`
      state.unavailableVersion = { version: meta.store, source: metaPath }
      warnings.push(warning('store-too-new', sessionId, message))
      return
    }
    if (meta.store !== CURRENT_STORE_VERSION) {
      warnings.push(warning('store-format-unsupported', sessionId, String(meta.store)))
      await this.discardStorage(sessionId, DISCARD_NAMES)
      return
    }
    if (meta.sessionFormat !== session.version) {
      warnings.push(warning('session-format-mismatch', sessionId, `${session.version} vs ${meta.sessionFormat}`))
      await this.discardStorage(sessionId, DISCARD_NAMES)
      return
    }

    const manifestPath = join(dir, MANIFEST_FILE)
    const rawManifest = await readTextIfExists(manifestPath)
    let manifest: Manifest | null = null
    if (rawManifest !== null) {
      try {
        manifest = parseManifest(JSON.parse(rawManifest) as unknown)
      } catch {
        manifest = null
      }
    }
    if (manifest === null) {
      warnings.push(warning('checkpoint-corrupt', MANIFEST_FILE))
      await this.discardStorage(sessionId, MANIFEST_DISCARD_NAMES)
      return
    }

    const messageIds = new Set(session.messageIds)
    // Order key: time, then safeFileId(messageId) in UTF-8 byte order. The
    // writer keeps time strictly increasing, so the tiebreak only orders
    // hand-edited or damaged manifests deterministically (spec §6, decided).
    const sorted = manifest.checkpoints
      .filter(checkpoint => messageIds.has(checkpoint.messageId))
      .sort((a, b) =>
        a.time - b.time
        || compareUtf8(safeFileId(a.messageId), safeFileId(b.messageId)))
    const trimmed = sorted.length > RETAINED_CHECKPOINTS
      ? sorted.slice(sorted.length - RETAINED_CHECKPOINTS)
      : sorted
    state.order = trimmed
    const latest = trimmed[trimmed.length - 1]
    if (latest !== undefined) state.lastTime = latest.time
    state.current = null
    this.seedNextVersions(state, trimmed)

    if (sequenceOf(trimmed) !== sequenceOf(manifest.checkpoints)) {
      await atomicWriteJson(
        manifestPath,
        serializeManifest({ store: CURRENT_STORE_VERSION, checkpoints: trimmed }),
      )
    }

    try {
      warnings.push(...await this.gc(sessionId, state))
    } catch (error) {
      warnings.push(warning('gc-failed', sessionId, errorMessage(error)))
    }
  }

  /**
   * Delete storage entries; the first failure propagates so a half-deleted
   * store can never be mistaken for a clean load. A retry resumes from the
   * leftover state (the meta entry leads `DISCARD_NAMES`), so transient
   * failures converge on the next load.
   */
  private async discardStorage(sessionId: string, names: readonly string[]): Promise<void> {
    const dir = this.sessionDir(sessionId)
    for (const name of names) {
      await removePathForce(join(dir, name), true)
    }
  }

  private seedNextVersions(state: SessionState, checkpoints: readonly Checkpoint[]): void {
    state.nextVersionByPath.clear()
    for (const checkpoint of checkpoints) {
      for (const [path, row] of Object.entries(checkpoint.files)) {
        const next = row.v + 1
        const existing = state.nextVersionByPath.get(path)
        if (existing === undefined || next > existing) {
          state.nextVersionByPath.set(path, next)
        }
      }
    }
  }

  private async ensureMeta(sessionId: string, sessionVersion: number): Promise<void> {
    const dir = this.sessionDir(sessionId)
    await ensureDir(join(dir, BLOBS_DIR))
    const metaPath = join(dir, META_FILE)
    try {
      await stat(metaPath)
      return
    } catch (error) {
      if (!isEnoent(error)) throw error
    }
    await ensureDir(dir)
    await atomicWriteJson(
      metaPath,
      serializeMeta({ store: CURRENT_STORE_VERSION, sessionFormat: sessionVersion }),
    )
  }

  private async persistManifest(sessionId: string, checkpoints: readonly Checkpoint[]): Promise<void> {
    await atomicWriteJson(
      join(this.sessionDir(sessionId), MANIFEST_FILE),
      serializeManifest({ store: CURRENT_STORE_VERSION, checkpoints: [...checkpoints] }),
    )
  }

  private blobPath(sessionId: string, hash: string): string {
    return join(this.sessionDir(sessionId), BLOBS_DIR, hash.slice(0, 2), hash)
  }

  private takeNextVersion(state: SessionState, filePath: string): number {
    const next = state.nextVersionByPath.get(filePath) ?? 1
    state.nextVersionByPath.set(filePath, next + 1)
    return next
  }

  private nextStageToken(state: SessionState): string {
    state.stageSeq++
    return `stage-${state.stageSeq}`
  }

  /** Re-derive every tracked path's row from the latest checkpoint. */
  private async scanFiles(
    sessionId: string,
    state: SessionState,
    previousFiles: Record<string, FileState>,
    warnings: StoreWarning[],
  ): Promise<Record<string, FileState>> {
    const next: Record<string, FileState> = {}
    for (const [path, row] of Object.entries(previousFiles)) {
      next[path] = await this.recheckRow(sessionId, state, path, row, warnings)
    }
    return next
  }

  private async recheckRow(
    sessionId: string,
    state: SessionState,
    filePath: string,
    previous: FileState,
    warnings: StoreWarning[],
  ): Promise<FileState> {
    let live: Stats | null
    try {
      live = await lstat(filePath)
    } catch (error) {
      if (!isEnoent(error)) {
        warnings.push(warning('probe-failed', filePath, errorMessage(error)))
        return previous
      }
      live = null
    }
    const parent = await locationPin(filePath)
    if (live !== null) {
      if (!isTrackableFile(live)) return previous
      if (this.maxFileBytes > 0 && live.size > this.maxFileBytes) return previous
      if (parent === null) {
        warnings.push(warning('no-location-pin', filePath))
        return previous
      }
      if (await this.contentUnchanged(sessionId, filePath, previous, live)) {
        return { ...previous, mode: modeOf(live), parent }
      }
      const v = this.takeNextVersion(state, filePath)
      try {
        const written = await this.writeBlob(sessionId, filePath)
        return { v, blob: written.hash, size: written.size, mode: written.mode, parent, mtimeMs: written.mtimeMs }
      } catch (error) {
        if (error instanceof OverCapError) return previous
        warnings.push(warning('copy-failed', filePath, errorMessage(error)))
        return previous
      }
    }
    if (previous.blob === null) return previous
    if (parent === null) {
      warnings.push(warning('no-location-pin', filePath))
      return previous
    }
    const v = this.takeNextVersion(state, filePath)
    return { v, blob: null, parent }
  }

  /**
   * Whether the live file still holds the recorded bytes. The recorded blob
   * slot must exist at the recorded size first — a missing or short blob
   * reports "changed", so capture re-copies the bytes and heals the slot.
   * Then the stat fast path (same size, mtime not newer than the row), then
   * a hash compare.
   */
  private async contentUnchanged(sessionId: string, filePath: string, previous: FileState, live: Stats): Promise<boolean> {
    if (previous.blob === null || previous.size === undefined) return false
    try {
      const blobStats = await lstat(this.blobPath(sessionId, previous.blob))
      if (!blobStats.isFile() || blobStats.size !== previous.size) return false
    } catch {
      return false
    }
    if (live.size === previous.size && previous.mtimeMs !== undefined && live.mtimeMs <= previous.mtimeMs) {
      return true
    }
    try {
      return await hashFile(filePath) === previous.blob
    } catch {
      return false
    }
  }

  /** Stream-copy into a blob temp while hashing, then rename into the content slot (dedup). */
  private async writeBlob(
    sessionId: string,
    sourcePath: string,
  ): Promise<{ hash: string; size: number; mtimeMs: number; mode: number }> {
    const blobsDir = join(this.sessionDir(sessionId), BLOBS_DIR)
    await ensureDir(blobsDir)
    this.blobTempSeq++
    const temp = join(blobsDir, `incoming-${process.pid}-${this.instanceTag}-${this.blobTempSeq}.tmp`)
    const written = await copyWithHash(sourcePath, temp, this.maxFileBytes)
    const slot = this.blobPath(sessionId, written.hash)
    try {
      await ensureDir(join(blobsDir, written.hash.slice(0, 2)))
      let exists = true
      try {
        await stat(slot)
      } catch (error) {
        if (isEnoent(error)) exists = false
        else throw error
      }
      if (exists) {
        await removeFileForce(temp)
      } else {
        await rename(temp, slot)
      }
    } catch (error) {
      try {
        await removeFileForce(temp)
      } catch {
        // best effort: the original error matters more
      }
      throw error
    }
    return written
  }

  /** Move a staging file into its blob slot; identical content already stored wins. */
  private async installBlob(sessionId: string, stagingFile: string, hash: string): Promise<void> {
    const slot = this.blobPath(sessionId, hash)
    await ensureDir(join(this.sessionDir(sessionId), BLOBS_DIR, hash.slice(0, 2)))
    let exists = true
    try {
      await stat(slot)
    } catch (error) {
      if (isEnoent(error)) exists = false
      else throw error
    }
    if (exists) {
      await removeFileForce(stagingFile)
      return
    }
    await rename(stagingFile, slot)
  }

  /** Copy a first-touch file into `staging/<token>` while hashing. */
  private async copyToStaging(
    sessionId: string,
    token: string,
    sourcePath: string,
  ): Promise<{ file: string; hash: string; size: number; mtimeMs: number; mode: number }> {
    const stagingDir = join(this.sessionDir(sessionId), STAGING_DIR)
    await ensureDir(stagingDir)
    const file = join(stagingDir, token)
    await removeFileForce(file)
    const written = await copyWithHash(sourcePath, file, this.maxFileBytes)
    return { file, ...written }
  }

  private async stageLocked(
    sessionId: string,
    state: SessionState,
    filePath: string,
  ): Promise<{ staged: boolean; token: string | null; warnings: StoreWarning[] }> {
    const notStaged = (warnings: StoreWarning[] = []): { staged: boolean; token: string | null; warnings: StoreWarning[] } =>
      ({ staged: false, token: null, warnings })
    const current = state.current
    if (current === null) return notStaged()
    if (!state.order.includes(current)) return notStaged()
    if (Object.hasOwn(current.files, filePath)) return notStaged()
    for (const capture of state.staged.values()) {
      if (capture.path === filePath) {
        capture.refs++
        const token = this.nextStageToken(state)
        state.staged.set(token, capture)
        return { staged: true, token, warnings: [] }
      }
    }
    const warnings: StoreWarning[] = []
    let live: Stats | null
    try {
      live = await lstat(filePath)
    } catch (error) {
      if (!isEnoent(error)) {
        warnings.push(warning('probe-failed', filePath, errorMessage(error)))
        return notStaged(warnings)
      }
      live = null
    }
    if (live !== null) {
      if (!isTrackableFile(live)) return notStaged()
      if (this.maxFileBytes > 0 && live.size > this.maxFileBytes) return notStaged()
    }
    const parent = await locationPin(filePath)
    if (parent === null) {
      warnings.push(warning('no-location-pin', filePath))
      return notStaged(warnings)
    }
    const token = this.nextStageToken(state)
    let capture: StagedCapture
    if (live !== null) {
      try {
        const copied = await this.copyToStaging(sessionId, token, filePath)
        capture = {
          path: filePath,
          checkpointRef: current,
          hash: copied.hash,
          stagingFile: copied.file,
          refs: 1,
          size: copied.size,
          mode: copied.mode,
          parent,
          mtimeMs: copied.mtimeMs,
        }
      } catch (error) {
        if (error instanceof OverCapError) return notStaged()
        warnings.push(warning('copy-failed', filePath, errorMessage(error)))
        return notStaged(warnings)
      }
    } else {
      capture = { path: filePath, checkpointRef: current, hash: null, stagingFile: null, refs: 1, parent }
    }
    state.staged.set(token, capture)
    return { staged: true, token, warnings }
  }

  private async commitLocked(
    sessionId: string,
    state: SessionState,
    token: string,
  ): Promise<{ recorded: boolean; warnings: StoreWarning[] }> {
    const capture = state.staged.get(token)
    if (capture === undefined) return { recorded: false, warnings: [] }
    state.staged.delete(token)
    capture.refs--
    const cleanupIfDone = async (): Promise<void> => {
      if (capture.refs === 0) await this.releaseCapture(sessionId, state, capture)
    }
    const index = state.order.indexOf(capture.checkpointRef)
    if (index === -1) {
      await cleanupIfDone()
      return { recorded: false, warnings: [] }
    }
    const checkpoint = state.order[index] as Checkpoint
    if (Object.hasOwn(checkpoint.files, capture.path)) {
      await cleanupIfDone()
      return { recorded: false, warnings: [] }
    }
    const v = this.takeNextVersion(state, capture.path)
    const row: FileState = capture.hash === null
      ? { v, blob: null, parent: capture.parent }
      : { v, blob: capture.hash, size: capture.size, mode: capture.mode, parent: capture.parent, mtimeMs: capture.mtimeMs }
    try {
      if (capture.stagingFile !== null && capture.hash !== null) {
        await this.installBlob(sessionId, capture.stagingFile, capture.hash)
      }
    } catch (error) {
      await cleanupIfDone()
      throw error
    }
    checkpoint.files[capture.path] = row
    try {
      await this.persistManifest(sessionId, state.order)
    } catch (error) {
      delete checkpoint.files[capture.path]
      await cleanupIfDone()
      throw error
    }
    const warnings: StoreWarning[] = []
    try {
      warnings.push(...await this.gc(sessionId, state))
    } catch (error) {
      warnings.push(warning('gc-failed', sessionId, errorMessage(error)))
    }
    return { recorded: true, warnings }
  }

  /** Drop a capture nobody references: its staging file, and its blob while unreferenced. */
  private async releaseCapture(sessionId: string, state: SessionState, capture: StagedCapture): Promise<void> {
    if (capture.stagingFile !== null) {
      try {
        await removeFileForce(capture.stagingFile)
      } catch {
        // best effort
      }
    }
    if (capture.hash !== null && !this.blobReferenced(state, capture.hash)) {
      try {
        await removeFileForce(this.blobPath(sessionId, capture.hash))
      } catch {
        // best effort
      }
    }
  }

  private blobReferenced(state: SessionState, hash: string): boolean {
    for (const checkpoint of state.order) {
      for (const row of Object.values(checkpoint.files)) {
        if (row.blob === hash) return true
      }
    }
    for (const capture of state.staged.values()) {
      if (capture.hash === hash) return true
    }
    return false
  }

  /** First row for `path` in a checkpoint after `fromIndex` (dense-manifest resolution). */
  private firstRowAfter(state: SessionState, fromIndex: number, path: string): FileState | undefined {
    for (let index = fromIndex + 1; index < state.order.length; index++) {
      const checkpoint = state.order[index] as Checkpoint
      if (Object.hasOwn(checkpoint.files, path)) return checkpoint.files[path]
    }
    return undefined
  }

  /**
   * Plan a rewind to the checkpoint at `targetIndex`: for every path in the
   * latest checkpoint, resolve its target row (the target's own row, else the
   * first later row) and classify it as restore/delete/skip/fail.
   */
  private async planLocked(
    sessionId: string,
    state: SessionState,
    targetIndex: number,
  ): Promise<RestorePlan> {
    const target = state.order[targetIndex] as Checkpoint
    const latest = state.order[state.order.length - 1] as Checkpoint
    const actions: PlannedAction[] = []
    const skipped: SkippedPath[] = []
    const failed: { path: string; message: string }[] = []
    for (const path of Object.keys(latest.files)) {
      let row: FileState | undefined = Object.hasOwn(target.files, path) ? target.files[path] : undefined
      if (row === undefined) row = this.firstRowAfter(state, targetIndex, path)
      if (row === undefined) {
        skipped.push({ path, reason: 'missing' })
        continue
      }
      if (row.parent === undefined) {
        skipped.push({ path, reason: 'parent' })
        continue
      }
      let live: Stats | null
      try {
        live = await lstat(path)
      } catch (error) {
        if (isEnoent(error)) {
          live = null
        } else {
          failed.push({ path, message: errorMessage(error) })
          continue
        }
      }
      if (row.blob === null) {
        if (live === null) continue
        if (!await parentStillMatches(path, row.parent)) {
          skipped.push({ path, reason: 'parent' })
          continue
        }
        if (await isUnsafeTarget(path)) {
          skipped.push({ path, reason: 'unsafe' })
          continue
        }
        actions.push({ path, kind: 'delete', row })
        continue
      }
      let blobOk = false
      try {
        const blobStats = await lstat(this.blobPath(sessionId, row.blob))
        blobOk = blobStats.isFile() && row.size !== undefined && blobStats.size === row.size
      } catch {
        blobOk = false
      }
      if (!blobOk) {
        // The live file may already hold the recorded bytes; then there is
        // nothing to restore and no failure to report.
        if (live !== null && live.isFile()) {
          try {
            if (await hashFile(path) === row.blob) continue
          } catch {
            // fall through to the failure below
          }
        }
        failed.push({ path, message: 'recorded version is missing or has the wrong size' })
        continue
      }
      if (!await parentStillMatches(path, row.parent)) {
        skipped.push({ path, reason: 'parent' })
        continue
      }
      if (await isUnsafeTarget(path)) {
        skipped.push({ path, reason: 'unsafe' })
        continue
      }
      if (live !== null && live.isFile() && this.maxFileBytes > 0 && live.size > this.maxFileBytes) {
        skipped.push({ path, reason: 'oversized' })
        continue
      }
      if (live !== null && live.isFile() && row.size !== undefined && live.size === row.size
        && row.mtimeMs !== undefined && live.mtimeMs < row.mtimeMs) {
        continue
      }
      if (live !== null && live.isFile()) {
        try {
          if (await hashFile(path) === row.blob) continue
        } catch (error) {
          failed.push({ path, message: errorMessage(error) })
          continue
        }
      }
      actions.push({ path, kind: 'restore', row })
    }
    actions.sort((a, b) => compareUtf8(a.path, b.path))
    skipped.sort((a, b) => compareUtf8(a.path, b.path))
    failed.sort((a, b) => compareUtf8(a.path, b.path))
    return { actions, skipped, failed }
  }

  /**
   * Write a recorded blob back onto its path: exclusive copy to a temp in
   * the target directory, size check, rename; a read-only target gets one
   * chmod-and-retry. The recorded mode is applied best-effort afterwards.
   */
  private async applyRestore(sessionId: string, filePath: string, row: FileState): Promise<void> {
    if (row.blob === null) return // delete actions never reach here
    await ensureDir(dirname(filePath))
    const temp = `${filePath}.dsh-rewind.tmp`
    await removeFileForce(temp)
    try {
      const copied = await copyExclusive(this.blobPath(sessionId, row.blob), temp)
      if (row.size !== undefined && copied !== row.size) {
        throw new Error(`restored size ${copied} does not match recorded size ${row.size}`)
      }
      try {
        await rename(temp, filePath)
      } catch (error) {
        let retried = false
        try {
          const targetStats = await lstat(filePath)
          const targetMode = modeOf(targetStats)
          if ((targetMode & 0o200) === 0) {
            await chmodBestEffort(filePath, targetMode | 0o200)
            await rename(temp, filePath)
            retried = true
          }
        } catch {
          // fall through to the original rename error
        }
        if (!retried) throw error
      }
      if (row.mode !== undefined) await chmodBestEffort(filePath, row.mode)
    } catch (error) {
      try {
        await removeFileForce(temp)
      } catch {
        // best effort: the original error matters more
      }
      throw error
    }
  }

  /**
   * Delete every blob/staging file not referenced by the retained order or
   * the in-memory staged captures, plus atomic-write temp leftovers.
   */
  private async gc(sessionId: string, state: SessionState): Promise<StoreWarning[]> {
    const warnings: StoreWarning[] = []
    const keepHashes = new Set<string>()
    for (const checkpoint of state.order) {
      for (const row of Object.values(checkpoint.files)) {
        if (row.blob !== null) keepHashes.add(row.blob)
      }
    }
    const keepStaging = new Set<string>()
    for (const capture of state.staged.values()) {
      if (capture.hash !== null) keepHashes.add(capture.hash)
      if (capture.stagingFile !== null) keepStaging.add(capture.stagingFile)
    }

    const dir = this.sessionDir(sessionId)
    let dirEntries: string[]
    try {
      dirEntries = await readdir(dir)
    } catch {
      dirEntries = []
    }
    for (const name of dirEntries) {
      if (!name.endsWith('.tmp')) continue
      if (!name.startsWith(`${MANIFEST_FILE}.`) && !name.startsWith(`${META_FILE}.`)) continue
      const file = join(dir, name)
      try {
        await removeFileForce(file)
      } catch (error) {
        warnings.push(warning('remove-failed', file, errorMessage(error)))
      }
    }

    await this.gcDirectory(join(dir, BLOBS_DIR), keepHashes, warnings)

    const stagingDir = join(dir, STAGING_DIR)
    let stagingEntries: string[]
    try {
      stagingEntries = await readdir(stagingDir)
    } catch {
      stagingEntries = []
    }
    for (const name of stagingEntries) {
      const file = join(stagingDir, name)
      if (keepStaging.has(file)) continue
      try {
        await removePathForce(file, true)
      } catch (error) {
        warnings.push(warning('remove-failed', file, errorMessage(error)))
      }
    }
    return warnings
  }

  /** Recursively delete files under `dirPath` whose name is not kept (all `.tmp` go). */
  private async gcDirectory(
    dirPath: string,
    keepHashes: ReadonlySet<string>,
    warnings: StoreWarning[],
  ): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dirPath, entry.name)
      if (entry.isDirectory()) {
        await this.gcDirectory(full, keepHashes, warnings)
        continue
      }
      if (!entry.name.endsWith('.tmp') && keepHashes.has(entry.name)) continue
      try {
        await removeFileForce(full)
      } catch (error) {
        warnings.push(warning('remove-failed', full, errorMessage(error)))
      }
    }
  }
}
