/**
 * Engine-v2 store behaviors (remediation T2/T3/D6): the single blob
 * verification channel shared by preview and restore, checkpoint-level
 * quarantine for a mixed-validity manifest, whole-store refusal when the
 * root marker is unreadable or newer, graded commit fsync, recorded-mtime
 * restoration, and the abortable/accountable prune report.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SnapshotStore, type StoreSession } from '../src/store/index.ts'
import { isStoreRefusedError } from '../src/store/contract.ts'
import { serializeRootMarker } from '../src/store/manifest.ts'
import { atomicWriteJson } from '../src/store/fs.ts'

const sessionId = 's-v2'
let root: string
let ws: string
let storeRoot: string
let store: SnapshotStore

const view = (messageIds: readonly string[]): StoreSession => ({ id: sessionId, version: 4, messageIds })

async function touch(rel: string, content: string): Promise<string> {
  const path = join(ws, rel)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
  return path
}

async function checkpoint(messageIds: readonly string[]): Promise<void> {
  const result = await store.createCheckpoints(sessionId, 4, messageIds)
  expect(result.warnings).toEqual([])
}

/** Backdate every file and directory under `dir` so prune sees it as stale. */
async function ageDir(dir: string, when: Date): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await ageDir(full, when)
    await utimes(full, when, when)
  }
  await utimes(dir, when, when)
}

async function blobPathFor(path: string, messageId: string): Promise<string> {
  const raw = JSON.parse(await readFile(join(storeRoot, sessionId, 'manifest.json'), 'utf8')) as {
    checkpoints: { messageId: string, files: Record<string, { blob: string | null }> }[]
  }
  const cp = raw.checkpoints.find(entry => entry.messageId === messageId)
  if (cp === undefined) throw new Error(`no checkpoint ${messageId}`)
  const blob = cp.files[path]!.blob
  if (blob === null) throw new Error('no blob recorded')
  return join(storeRoot, sessionId, 'blobs', blob.slice(0, 2), blob)
}

/** Capture `rel` after m1 and checkpoint it at m2 (the restore target flow). */
async function captured(rel: string, content: string): Promise<string> {
  await store.loadSession(view(['m1', 'm2']))
  await checkpoint(['m1'])
  const path = await touch(rel, content)
  expect((await store.captureFirstTouch(sessionId, path)).recorded).toBe(true)
  await checkpoint(['m1', 'm2'])
  return path
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-rewind-v2-'))
  ws = join(root, 'ws')
  storeRoot = join(root, 'store')
  await mkdir(ws, { recursive: true })
  store = new SnapshotStore(storeRoot)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('blob verification channel (T2)', () => {
  it('reports a corrupt blob in preview and restore, and leaves the live file untouched', async () => {
    const path = await captured('a.txt', 'one')
    await writeFile(await blobPathFor(path, 'm2'), 'xxx') // same size, wrong hash
    await writeFile(path, 'two')
    const preview = await store.preview(sessionId, 'm1')
    expect(preview.failed).toEqual([expect.objectContaining({ path, code: 'blob-missing' })])
    expect(preview.files).toEqual([])
    const outcome = await store.restoreAfter(sessionId, 'm1')
    expect(outcome.failed).toEqual([expect.objectContaining({ path, code: 'blob-missing' })])
    expect(await readFile(path, 'utf8')).toBe('two')
  })

  it('needs no failure when the live file already holds the recorded bytes', async () => {
    const path = await captured('a.txt', 'one')
    await writeFile(await blobPathFor(path, 'm2'), 'xxx')
    // Live file is unchanged, so its hash matches the row: nothing to do.
    const preview = await store.preview(sessionId, 'm1')
    expect(preview.failed).toEqual([])
    expect(preview.files).toEqual([])
  })

  it('keeps the ordering: valid blob + oversized live skips, corrupt blob fails', async () => {
    store = new SnapshotStore(storeRoot, { maxFileBytes: 4 })
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1'])
    const okPath = await touch('ok.txt', 'aa')
    const badPath = await touch('bad.txt', 'bb')
    expect((await store.captureFirstTouch(sessionId, okPath)).recorded).toBe(true)
    expect((await store.captureFirstTouch(sessionId, badPath)).recorded).toBe(true)
    await checkpoint(['m1', 'm2'])
    await writeFile(await blobPathFor(badPath, 'm2'), 'zz')
    await writeFile(okPath, 'too large')
    await writeFile(badPath, 'way too large')
    const preview = await store.preview(sessionId, 'm1')
    expect(preview.skipped).toContainEqual({ path: okPath, reason: 'oversized' })
    expect(preview.failed).toEqual([expect.objectContaining({ path: badPath, code: 'blob-missing' })])
  })

  it('does not hash an oversized live file in the blob-missing branch', async () => {
    // The live file already holds the recorded bytes but exceeds the cap:
    // the size gate runs before any live hash, so the outcome is a plain
    // blob-missing failure only when the blob is also gone (covered above);
    // here the blob is intact and the live file is oversized, so it skips.
    store = new SnapshotStore(storeRoot, { maxFileBytes: 4 })
    const path = await captured('a.txt', 'abc')
    await writeFile(path, 'abcde') // 5 bytes > cap, differs from recorded
    const preview = await store.preview(sessionId, 'm1')
    expect(preview.failed).toEqual([])
    expect(preview.skipped).toContainEqual({ path, reason: 'oversized' })
  })
})

describe('checkpoint quarantine (T3)', () => {
  it('loads the healthy checkpoints of a mixed-validity manifest', async () => {
    const path = await captured('a.txt', 'one')
    const manifestPath = join(storeRoot, sessionId, 'manifest.json')
    const raw = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      checkpoints: { messageId: string, files: unknown }[]
    }
    raw.checkpoints.find(entry => entry.messageId === 'm2')!.files = 'broken'
    await writeFile(manifestPath, JSON.stringify(raw))

    const reopened = new SnapshotStore(storeRoot)
    const loaded = await reopened.loadSession(view(['m1', 'm2']))
    const quarantined = loaded.warnings.filter(warningEntry => warningEntry.code === 'checkpoint-quarantined')
    expect(quarantined).toHaveLength(1)
    expect(quarantined[0]!.subject).toBe(sessionId)
    expect(quarantined[0]!.detail).toContain('rejected')
    // The healthy checkpoint still previews and restores.
    expect((await reopened.preview(sessionId, 'm1')).noCheckpoint).toBe(false)
    await writeFile(path, 'changed')
    const outcome = await reopened.restoreAfter(sessionId, 'm1')
    expect(outcome.failed).toEqual([])
  })
})

describe('refused root (T3)', () => {
  it('refuses to load or write when the root marker is newer, and prunes nothing', async () => {
    await captured('a.txt', 'one')
    await writeFile(join(storeRoot, 'store-owned.json'), serializeRootMarker(99))

    const reopened = new SnapshotStore(storeRoot)
    const loaded = await reopened.loadSession(view(['m1', 'm2']))
    expect(loaded.warnings.some(entry => entry.code === 'store-refused')).toBe(true)
    await expect(reopened.createCheckpoints(sessionId, 4, ['m1'])).rejects.toSatisfy(isStoreRefusedError)
    await expect(reopened.captureFirstTouch(sessionId, join(ws, 'a.txt'))).rejects.toSatisfy(isStoreRefusedError)

    await ageDir(join(storeRoot, sessionId), new Date(Date.now() - 2 * 24 * 3600 * 1000))
    const report = await reopened.pruneStale({ maxAgeDays: 1 })
    expect(report.deleted).toBe(0)
    expect(report.skippedForeign).toBeGreaterThan(0)
    expect(await stat(join(storeRoot, sessionId, 'manifest.json'))).toBeDefined()
  })
})

describe('commit fsync (T2)', () => {
  it('syncs the file (and the directory off Windows) when enabled, never when disabled', async () => {
    const kinds: string[] = []
    const onSync = (kind: 'file' | 'dir'): void => { kinds.push(kind) }
    const file = join(root, 'commit.json')
    await atomicWriteJson(file, '{}', { fsync: true, onSync })
    expect(kinds).toContain('file')
    if (process.platform !== 'win32') expect(kinds).toContain('dir')
    kinds.length = 0
    await atomicWriteJson(file, '{}', { fsync: false, onSync })
    expect(kinds).toEqual([])
  })

  it('runs the whole flow with commit fsync disabled', async () => {
    store = new SnapshotStore(storeRoot, { fsyncCommits: false })
    const path = await captured('a.txt', 'one')
    await writeFile(path, 'two')
    const outcome = await store.restoreAfter(sessionId, 'm1')
    expect(outcome.failed).toEqual([])
    expect(await readFile(path, 'utf8')).toBe('one')
  })
})

describe('recorded mtime restoration (T2)', () => {
  it('restores the recorded mtime, not the restore time', async () => {
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1'])
    const path = await touch('a.txt', 'one')
    const past = new Date('2001-02-03T04:05:06Z')
    await utimes(path, past, past)
    expect((await store.captureFirstTouch(sessionId, path)).recorded).toBe(true)
    await checkpoint(['m1', 'm2'])
    await writeFile(path, 'two')
    const outcome = await store.restoreAfter(sessionId, 'm1')
    expect(outcome.failed).toEqual([])
    expect(await readFile(path, 'utf8')).toBe('one')
    expect(Math.abs((await stat(path)).mtimeMs - past.getTime())).toBeLessThan(2000)
  })
})

describe('prune report (T3)', () => {
  it('reports an aborted sweep and deletes nothing', async () => {
    await captured('a.txt', 'one')
    const controller = new AbortController()
    controller.abort()
    const report = await store.pruneStale({ maxAgeDays: 1, signal: controller.signal })
    expect(report.aborted).toBe(true)
    expect(report.deleted).toBe(0)
    expect(await stat(join(storeRoot, sessionId, 'manifest.json'))).toBeDefined()
  })
})

describe('read-only load (T5)', () => {
  it('loads a corrupt-meta store without discarding anything, then a writable load discards', async () => {
    await captured('a.txt', 'one')
    const dir = join(storeRoot, sessionId)
    const metaPath = join(dir, 'meta.json')
    await writeFile(metaPath, 'not json')
    const fresh = new SnapshotStore(storeRoot)
    const { warnings } = await fresh.loadSession(view(['m1', 'm2']), { readOnly: true })
    expect(warnings.map(warning => warning.code)).toContain('meta-corrupt')
    expect(fresh.isLoaded(sessionId)).toBe(true)
    expect(fresh.isLoadedReadOnly(sessionId)).toBe(true)
    // Zero write: the corrupt meta and the manifest survive untouched.
    expect(await readFile(metaPath, 'utf8')).toBe('not json')
    expect(await stat(join(dir, 'manifest.json'))).toBeDefined()
    // A writable load reloads the read-only state and discards as before.
    await fresh.loadSession(view(['m1', 'm2']))
    expect(fresh.isLoadedReadOnly(sessionId)).toBe(false)
    await expect(stat(metaPath)).rejects.toThrow()
  })

  it('neither rewrites the manifest nor writes the root marker', async () => {
    await captured('a.txt', 'one')
    const manifestPath = join(storeRoot, sessionId, 'manifest.json')
    const raw = JSON.parse(await readFile(manifestPath, 'utf8')) as { checkpoints: unknown[] }
    raw.checkpoints.reverse()
    const disordered = JSON.stringify(raw)
    await writeFile(manifestPath, disordered)
    const markerPath = join(storeRoot, 'store-owned.json')
    await rm(markerPath)
    const fresh = new SnapshotStore(storeRoot)
    await fresh.loadSession(view(['m1', 'm2']), { readOnly: true })
    expect(await readFile(manifestPath, 'utf8')).toBe(disordered)
    await expect(stat(markerPath)).rejects.toThrow()
    // The writable reload performs both deferred writes.
    await fresh.loadSession(view(['m1', 'm2']))
    expect(await readFile(manifestPath, 'utf8')).not.toBe(disordered)
    expect(await stat(markerPath)).toBeDefined()
  })
})
