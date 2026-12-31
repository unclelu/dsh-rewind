/**
 * Checkpoint store tests: dense per-message manifests, shared versions, the
 * retention window, load/orphan cleanup and the fail-closed metadata rules.
 * Everything runs against real files under a temporary directory.
 */
import { chmod, link, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STORE_VERSION_UNSUPPORTED, SnapshotStore, UnknownStoreVersionError, isUnknownStoreVersionError, type Checkpoint, type StoreSession } from '../src/store/index.ts'

// Directional failure injection: when armed, `rm` rejects for paths ending
// in `targetSuffix`, decrementing `failuresLeft` per refusal; `copyFile`
// rejects while `copySuffix` matches the destination. Everything else
// delegates to the real implementation.
const rmControl = vi.hoisted(() => ({ failuresLeft: 0, targetSuffix: '' }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (rmControl.failuresLeft > 0 && String(path).endsWith(rmControl.targetSuffix)) {
        rmControl.failuresLeft--
        throw new Error('simulated rm failure')
      }
      return actual.rm(path, options)
    },
    copyFile: async (src: string, dest: string, mode?: Parameters<typeof actual.copyFile>[2]) => actual.copyFile(src, dest, mode),
  }
})

let root: string
let ws: string
let storeRoot: string
let store: SnapshotStore
const sessionId = 'checkpoint-session'
const posixOnly = process.platform !== 'win32'

const view = (messageIds: readonly string[], version = 4): StoreSession => ({
  id: sessionId,
  version,
  messageIds,
})

async function touch(rel: string, content: string | Buffer): Promise<string> {
  const path = join(ws, rel)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
  return path
}

async function checkpoint(messageIds: readonly string[], version = 4): Promise<void> {
  const result = await store.createCheckpoints(sessionId, version, messageIds)
  expect(result.warnings).toEqual([])
}

async function readManifestCheckpoints(): Promise<Checkpoint[]> {
  const raw = await readFile(join(storeRoot, sessionId, 'manifest.json'), 'utf8')
  return (JSON.parse(raw) as { checkpoints: Checkpoint[] }).checkpoints
}

async function readCheckpoint(messageId: string): Promise<Checkpoint> {
  const found = (await readManifestCheckpoints()).find(cp => cp.messageId === messageId)
  if (found === undefined) throw new Error(`no checkpoint for ${messageId}`)
  return found
}

async function checkpointFiles(): Promise<string[]> {
  return (await readManifestCheckpoints()).map(cp => cp.messageId)
}

async function blobFiles(): Promise<string[]> {
  const found: string[] = []
  async function walk(dir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (!entry.name.endsWith('.tmp')) found.push(full)
    }
  }
  await walk(join(storeRoot, sessionId, 'blobs'))
  return found.sort()
}

async function stagingFiles(): Promise<string[]> {
  return (await readdir(join(storeRoot, sessionId, 'staging')).catch(() => [] as string[])).sort()
}

beforeEach(async () => {
  rmControl.failuresLeft = 0
  rmControl.targetSuffix = ''
  root = await mkdtemp(join(tmpdir(), 'dsh-rewind-checkpoint-'))
  ws = join(root, 'ws')
  storeRoot = join(root, 'store')
  await mkdir(ws, { recursive: true })
  store = new SnapshotStore(storeRoot)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('checkpoint creation', () => {
  it('writes one dense manifest per message and makes the last current', async () => {
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1', 'm2'])
    expect(await checkpointFiles()).toHaveLength(2)
    expect((await readCheckpoint('m1')).files).toEqual({})
    expect((await readCheckpoint('m2')).files).toEqual({})

    const file = await touch('a.txt', 'one')
    const first = await store.captureFirstTouch(sessionId, file)
    expect(first.recorded).toBe(true)
    const m2 = await readCheckpoint('m2')
    expect(m2.files[file]).toMatchObject({ v: 1, blob: expect.stringMatching(/^[0-9a-f]{64}$/), size: 3 })
    expect((await readCheckpoint('m1')).files).toEqual({})
  })

  it('records a first touch only once', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    expect((await store.captureFirstTouch(sessionId, file)).recorded).toBe(true)
    expect((await store.captureFirstTouch(sessionId, file)).recorded).toBe(false)
    expect(Object.keys((await readCheckpoint('m1')).files)).toEqual([file])
    expect(await blobFiles()).toHaveLength(1)
  })

  it('stages a first touch without exposing it until commit', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    const staged = await store.stageFirstTouch(sessionId, file)
    expect(staged).toMatchObject({ staged: true, token: expect.any(String), warnings: [] })
    expect((await readCheckpoint('m1')).files).toEqual({})
    expect(await store.preview(sessionId, 'm1')).toMatchObject({ files: [], skipped: [], noCheckpoint: false })
    expect(await stagingFiles()).toHaveLength(1)
    expect(await blobFiles()).toEqual([])

    await store.discardFirstTouch(sessionId, staged.token!)
    expect((await readCheckpoint('m1')).files).toEqual({})
    expect(await stagingFiles()).toEqual([])
    expect(await blobFiles()).toEqual([])
  })

  it('commits a staged first touch exactly once', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    const staged = await store.stageFirstTouch(sessionId, file)
    expect(await store.commitFirstTouch(sessionId, staged.token!)).toMatchObject({ recorded: true, warnings: [] })
    expect((await readCheckpoint('m1')).files[file]).toMatchObject({ v: 1, blob: expect.stringMatching(/^[0-9a-f]{64}$/), size: 3 })
    expect((await store.commitFirstTouch(sessionId, staged.token!)).recorded).toBe(false)
    expect(await store.discardFirstTouch(sessionId, staged.token!)).toBeUndefined()
    expect(await blobFiles()).toHaveLength(1)
  })

  it('reuses the staged preimage when the same path is staged twice', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    const first = await store.stageFirstTouch(sessionId, file)
    await writeFile(file, 'changed!')
    const second = await store.stageFirstTouch(sessionId, file)
    expect(second.staged).toBe(true)
    expect(second.token).not.toBe(first.token)
    await store.discardFirstTouch(sessionId, first.token!)
    expect((await store.commitFirstTouch(sessionId, second.token!)).recorded).toBe(true)
    expect((await readCheckpoint('m1')).files[file]).toMatchObject({ v: 1, size: 3 })
    expect(await blobFiles()).toHaveLength(1)
  })

  it('discards staged preimages and their blobs on abandonCurrent', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    const staged = await store.stageFirstTouch(sessionId, file)
    expect(await stagingFiles()).toHaveLength(1)
    await store.abandonCurrent(sessionId)
    expect(await stagingFiles()).toEqual([])
    expect(await blobFiles()).toEqual([])
    expect((await store.commitFirstTouch(sessionId, staged.token!)).recorded).toBe(false)
    expect((await readCheckpoint('m1')).files).toEqual({})
  })

  it('records an absent file as a null v1 row', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = join(ws, 'created.txt')
    expect((await store.captureFirstTouch(sessionId, file)).recorded).toBe(true)
    expect((await readCheckpoint('m1')).files[file]).toMatchObject({ v: 1, blob: null })
    expect(await blobFiles()).toHaveLength(0)
  })

  it('rechecks tracked files at the next boundary and reuses unchanged versions', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    await store.captureFirstTouch(sessionId, file)

    await checkpoint(['m2'])
    const m2 = await readCheckpoint('m2')
    expect(m2.files[file]).toMatchObject({ v: 1, blob: expect.stringMatching(/^[0-9a-f]{64}$/) })

    await writeFile(file, 'two')
    await checkpoint(['m3'])
    const m3 = await readCheckpoint('m3')
    expect(m3.files[file]).toMatchObject({ v: 2, blob: expect.stringMatching(/^[0-9a-f]{64}$/), size: 3 })
    expect(await blobFiles()).toHaveLength(2)
  })

  it('stores identical content under one content-addressed blob', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const a = await touch('a.txt', 'same')
    const b = await touch('b.txt', 'same')
    expect((await store.captureFirstTouch(sessionId, a)).recorded).toBe(true)
    expect((await store.captureFirstTouch(sessionId, b)).recorded).toBe(true)
    expect(await blobFiles()).toHaveLength(1)
    const files = (await readCheckpoint('m1')).files
    expect(files[a]!.blob).toBe(files[b]!.blob)
  })

  it('reuses the previous row on the stat fast path when mtime is not newer', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    await store.captureFirstTouch(sessionId, file)
    const before = (await readCheckpoint('m1')).files[file]!
    // Same-size edit with the mtime forced not-newer than the recorded row:
    // the stat fast path reuses the row without hashing (documented behavior).
    await writeFile(file, 'two')
    const past = new Date((before.mtimeMs ?? 0) - 1000)
    await utimes(file, past, past)
    await checkpoint(['m2'])
    expect((await readCheckpoint('m2')).files[file]).toMatchObject({ v: 1, blob: before.blob })
  })

  it('keeps the previous row when a tracked file grows over the cap', async () => {
    store = new SnapshotStore(storeRoot, { maxFileBytes: 4 })
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'ok')
    await store.captureFirstTouch(sessionId, file)
    const before = (await readCheckpoint('m1')).files[file]
    await writeFile(file, 'too large')
    await checkpoint(['m2'])
    expect((await readCheckpoint('m2')).files[file]).toEqual(before)
    expect((await store.preview(sessionId, 'm2')).skipped).toEqual([{ path: file, reason: 'oversized' }])
  })

  it('returns actions and oversized skips from one preview call', async () => {
    store = new SnapshotStore(storeRoot, { maxFileBytes: 4 })
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1'])
    const changed = await touch('changed.txt', 'ok')
    const big = await touch('big.txt', 'ok')
    await store.captureFirstTouch(sessionId, changed)
    await store.captureFirstTouch(sessionId, big)
    await checkpoint(['m2'])
    await writeFile(changed, 'new')
    await writeFile(big, 'too large')

    const preview = await store.preview(sessionId, 'm2')
    expect(preview.files).toEqual([{ path: changed, action: 'restore' }])
    expect(preview.skipped).toEqual([{ path: big, reason: 'oversized' }])
  })

  it('does not track a file first seen over the cap', async () => {
    store = new SnapshotStore(storeRoot, { maxFileBytes: 4 })
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('big.txt', 'too large')
    expect((await store.captureFirstTouch(sessionId, file)).recorded).toBe(false)
    await checkpoint(['m2'])
    expect((await readCheckpoint('m2')).files).toEqual({})
    expect((await store.preview(sessionId, 'm2')).skipped).toEqual([])
  })

  it.runIf(posixOnly)('does not follow a symlink planted at a JSON temp name', async () => {
    await store.loadSession(view(['m1']))
    const dir = join(storeRoot, sessionId)
    await mkdir(dir, { recursive: true })
    const victim = join(root, 'victim.json')
    await writeFile(victim, 'victim', 'utf8')
    await symlink(victim, join(dir, 'manifest.json.tmp'))
    await checkpoint(['m1'])
    expect(await readFile(victim, 'utf8')).toBe('victim')
    expect(await readCheckpoint('m1')).toBeDefined()
  })

  it('abandons the current checkpoint when a batch cannot be written', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    await store.captureFirstTouch(sessionId, file)
    // Make the next manifest write fail after the current was reset.
    const manifest = join(storeRoot, sessionId, 'manifest.json')
    await rm(manifest, { force: true })
    await mkdir(manifest)
    await expect(store.createCheckpoints(sessionId, 4, ['m2'])).rejects.toThrow()
    const later = join(ws, 'later.txt')
    await writeFile(later, 'two')
    expect((await store.captureFirstTouch(sessionId, later)).recorded).toBe(false)
  })

  it('does not track hard links', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const hard = join(ws, 'hard.txt')
    await writeFile(hard, 'two')
    const hardLink = join(ws, 'hard-link.txt')
    await link(hard, hardLink)
    expect((await store.captureFirstTouch(sessionId, hardLink)).recorded).toBe(false)
    expect(await readCheckpoint('m1').then(cp => cp.files)).toEqual({})
  })

  it.runIf(posixOnly)('does not track symlinks', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const target = await touch('target.txt', 'one')
    const symlinkPath = join(ws, 'link.txt')
    await symlink(target, symlinkPath)
    expect((await store.captureFirstTouch(sessionId, symlinkPath)).recorded).toBe(false)
    expect(await readCheckpoint('m1').then(cp => cp.files)).toEqual({})
  })
})

describe('restore outcome ordering', () => {
  it('sorts skipped and failed by path across plan- and execution-time entries', async () => {
    store = new SnapshotStore(storeRoot, { maxFileBytes: 4 })
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1'])
    const execFail = await touch('a-fail-exec.txt', 'a1')
    const planFail = await touch('m-fail-plan.txt', 'b1')
    const planSkip = await touch('z-skip.txt', 'c1')
    const earlySkip = await touch('b-skip.txt', 'd1')
    for (const file of [execFail, planFail, planSkip]) {
      expect((await store.captureFirstTouch(sessionId, file)).recorded).toBe(true)
    }
    // Captured last, so manifest order collects it after z-skip; only the
    // sort can put b-skip first.
    expect((await store.captureFirstTouch(sessionId, earlySkip)).recorded).toBe(true)
    await checkpoint(['m2'])
    // Live state at restore time: the exec-fail and plan-fail files differ
    // from their rows; the plan-skip file exceeds the cap.
    await writeFile(execFail, 'new!')
    await writeFile(planFail, 'new!')
    await writeFile(planSkip, 'too large')
    await writeFile(earlySkip, 'too large')
    // Plan-time failure: the recorded blob for planFail is gone.
    const blob = (await readCheckpoint('m2')).files[planFail]!.blob!
    await rm(join(storeRoot, sessionId, 'blobs', blob.slice(0, 2), blob))
    // Execution-time failure: hold execFail open and make its directory
    // read-only, so the restore onto it refuses at execution time (the
    // copyFile injection no longer applies — restore writes via streams).
    const execDir = dirname(execFail)
    const lockHandle = await open(execFail, 'r+')
    await chmod(execDir, 0o500)
    let outcome: Awaited<ReturnType<typeof store.restoreAfter>>
    try {
      outcome = await store.restoreAfter(sessionId, 'm1')
    } finally {
      await chmod(execDir, 0o700)
      await lockHandle.close()
    }
    expect(outcome.skipped).toEqual([
      { path: earlySkip, reason: 'oversized' },
      { path: planSkip, reason: 'oversized' },
    ])
    expect(outcome.failed.map(entry => entry.path)).toEqual([execFail, planFail])
  })
})

describe('load and retention', () => {
  it('drops manifests whose message is no longer in the session log', async () => {
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1', 'm2'])
    expect(await checkpointFiles()).toHaveLength(2)
    const reopened = new SnapshotStore(storeRoot)
    const result = await reopened.loadSession(view(['m1']))
    expect(result.warnings).toEqual([])
    expect(await checkpointFiles()).toHaveLength(1)
    expect(await readCheckpoint('m1')).toBeDefined()
  })

  it('drops and records a corrupt manifest', async () => {
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1', 'm2'])
    const manifest = join(storeRoot, sessionId, 'manifest.json')
    await writeFile(manifest, '{', 'utf8')
    const reopened = new SnapshotStore(storeRoot)
    const result = await reopened.loadSession(view(['m1', 'm2']))
    expect(result.warnings).toContainEqual({ code: 'checkpoint-corrupt', subject: 'manifest.json' })
    await expect(stat(manifest)).rejects.toThrow()
    await expect(stat(join(storeRoot, sessionId, 'blobs'))).rejects.toThrow()
    await expect(stat(join(storeRoot, sessionId, 'staging'))).rejects.toThrow()
  })

  it('retains only the newest 100 manifests', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `m${index + 1}`)
    await store.loadSession(view(ids))
    await checkpoint(ids)
    expect(await checkpointFiles()).toHaveLength(100)
    await expect(readCheckpoint('m1')).rejects.toThrow()
    expect(await readCheckpoint('m101')).toBeDefined()
  })

  it('deletes a version once no retained manifest references it', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    await store.captureFirstTouch(sessionId, file)
    await writeFile(file, 'two')
    const ids = Array.from({ length: 100 }, (_, index) => `n${index + 1}`)
    const all = ['m1', ...ids]
    for (const id of ids) await checkpoint([id])
    // m1 is evicted; the 100 newer manifests all point at v2.
    expect(await blobFiles()).toHaveLength(1)
    expect((await readCheckpoint('n100')).files[file]).toMatchObject({ v: 2 })
    // Loading with the full log keeps the same window.
    const reopened = new SnapshotStore(storeRoot)
    await reopened.loadSession(view(all))
    expect(await blobFiles()).toHaveLength(1)
  })

  it('ignores a legacy layout without reading it', async () => {
    await mkdir(join(storeRoot, sessionId, '5'), { recursive: true })
    await writeFile(join(storeRoot, sessionId, '5', 'call.json'), '{"callId":"c"}', 'utf8')
    await writeFile(join(storeRoot, sessionId, 'journal-op.json'), '{}', 'utf8')
    const result = await store.loadSession(view(['m1']))
    expect(result.warnings).toContainEqual({ code: 'legacy-data-ignored', subject: sessionId })
    await expect(stat(join(storeRoot, sessionId, '5', 'call.json'))).resolves.toBeDefined()
    expect(await store.restoreAfter(sessionId, 'm1')).toMatchObject({ noCheckpoint: true, restored: [], deleted: [] })
  })

  it('ignores crash leftovers and reclaims orphan versions on load', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    expect((await store.captureFirstTouch(sessionId, file)).recorded).toBe(true)
    const sessionDir = join(storeRoot, sessionId)
    const blobsDir = join(sessionDir, 'blobs')
    const orphan = join(blobsDir, 'ff', 'f'.repeat(64))
    const blobTmp = join(blobsDir, 'ab', 'crashed.tmp')
    const manifestTmp = join(sessionDir, 'manifest.json.tmp')
    const metaTmp = join(sessionDir, 'meta.json.tmp')
    const stagingOrphan = join(sessionDir, 'staging', 'stage-999')
    await mkdir(join(blobsDir, 'ff'), { recursive: true })
    await mkdir(join(blobsDir, 'ab'), { recursive: true })
    await mkdir(join(sessionDir, 'staging'), { recursive: true })
    for (const leftover of [orphan, blobTmp, manifestTmp, metaTmp, stagingOrphan]) {
      await writeFile(leftover, 'crashed', 'utf8')
    }

    const reopened = new SnapshotStore(storeRoot)
    const result = await reopened.loadSession(view(['m1']))
    expect(result.warnings).toEqual([])
    expect(await blobFiles()).toHaveLength(1)
    for (const leftover of [orphan, blobTmp, manifestTmp, metaTmp, stagingOrphan]) {
      await expect(stat(leftover)).rejects.toThrow()
    }
  })

  it('creates new storage alongside legacy data without touching it', async () => {
    const legacy = join(storeRoot, sessionId, '5')
    await mkdir(legacy, { recursive: true })
    await writeFile(join(legacy, 'call.json'), '{}', 'utf8')
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    await expect(stat(join(legacy, 'call.json'))).resolves.toBeDefined()
    await expect(stat(join(storeRoot, sessionId, 'meta.json'))).resolves.toBeDefined()
    await expect(stat(join(storeRoot, sessionId, 'blobs'))).resolves.toBeDefined()
  })

  it('treats a different session id as an empty store', async () => {
    await store.loadSession(view(['m1']))
    await checkpoint(['m1'])
    const other = new SnapshotStore(storeRoot)
    await other.loadSession({ id: 'other-session', version: 4, messageIds: ['m1'] })
    expect(await other.restoreAfter('other-session', 'm1')).toMatchObject({ noCheckpoint: true })
    await expect(stat(join(storeRoot, 'other-session'))).rejects.toThrow()
  })

  it('discards a lower store format with a store-specific warning', async () => {
    const dir = join(storeRoot, sessionId)
    await mkdir(join(dir, 'checkpoints'), { recursive: true })
    const meta = join(dir, 'meta.json')
    await writeFile(meta, JSON.stringify({ store: 3, sessionFormat: 4 }), 'utf8')
    await writeFile(join(dir, 'checkpoints', 'm1.json'), '{}', 'utf8')
    const result = await store.loadSession(view(['m1']))
    expect(result.warnings).toContainEqual({ code: 'store-format-unsupported', subject: sessionId, detail: '3' })
    // The discard must physically remove the old meta, or the version gate
    // would keep rejecting the fresh v4 storage forever (deadlock regression).
    await expect(stat(meta)).rejects.toThrow()
    await expect(stat(join(dir, 'checkpoints'))).rejects.toThrow()
    expect(await store.readStoreVersion(sessionId)).toBeNull()
    const reopened = new SnapshotStore(storeRoot)
    expect((await reopened.loadSession(view(['m1']))).warnings).toEqual([])
  })

  it('discards only the new storage when the session format changed', async () => {
    const dir = join(storeRoot, sessionId)
    const legacy = join(dir, '7')
    await mkdir(legacy, { recursive: true })
    await writeFile(join(legacy, 'old.json'), '{}', 'utf8')
    await writeFile(join(dir, 'meta.json'), JSON.stringify({ store: 4, sessionFormat: 3 }), 'utf8')
    await writeFile(join(dir, 'manifest.json'), '{"store":4,"checkpoints":[]}', 'utf8')
    await mkdir(join(dir, 'blobs', 'ab'), { recursive: true })
    await writeFile(join(dir, 'blobs', 'ab', 'c'.repeat(64)), 'x', 'utf8')
    await mkdir(join(dir, 'staging'), { recursive: true })

    const result = await store.loadSession(view(['m1'], 4))
    expect(result.warnings).toContainEqual({ code: 'session-format-mismatch', subject: sessionId, detail: '4 vs 3' })
    await expect(stat(join(dir, 'meta.json'))).rejects.toThrow()
    await expect(stat(join(dir, 'manifest.json'))).rejects.toThrow()
    await expect(stat(join(dir, 'blobs'))).rejects.toThrow()
    await expect(stat(join(dir, 'staging'))).rejects.toThrow()
    await expect(stat(join(legacy, 'old.json'))).resolves.toBeDefined()
    expect(await store.restoreAfter(sessionId, 'm1')).toMatchObject({ noCheckpoint: true })
  })
})

describe('fail-closed metadata', () => {
  it('refuses reads and writes from a newer store', async () => {
    const dir = join(storeRoot, sessionId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), JSON.stringify({ store: 5, sessionFormat: 4 }), 'utf8')
    await store.loadSession(view(['m1']))
    expect(await store.readStoreVersion(sessionId)).toBe(5)
    await expect(store.createCheckpoints(sessionId, 4, ['m2'])).rejects.toMatchObject({ code: STORE_VERSION_UNSUPPORTED })
    await expect(store.restoreAfter(sessionId, 'm1')).rejects.toBeInstanceOf(UnknownStoreVersionError)
    await expect(store.preview(sessionId, 'm1')).rejects.toBeInstanceOf(UnknownStoreVersionError)
  })

  it('recognizes the unsupported-version failure by shape, not class identity', () => {
    expect(isUnknownStoreVersionError({ code: STORE_VERSION_UNSUPPORTED, version: 9, source: '/x/meta.json' })).toBe(true)
    expect(isUnknownStoreVersionError({ code: STORE_VERSION_UNSUPPORTED, version: 9 })).toBe(false)
    expect(isUnknownStoreVersionError(new Error('other'))).toBe(false)
  })

  it('discards new storage when meta is corrupt but leaves legacy members', async () => {
    const dir = join(storeRoot, sessionId)
    const legacy = join(dir, 'rescue')
    await mkdir(legacy, { recursive: true })
    await writeFile(join(dir, 'meta.json'), '{', 'utf8')
    await writeFile(join(dir, 'manifest.json'), '{"store":4,"checkpoints":[]}', 'utf8')
    await mkdir(join(dir, 'blobs', 'ab'), { recursive: true })
    await writeFile(join(dir, 'blobs', 'ab', 'c'.repeat(64)), 'x', 'utf8')

    const result = await store.loadSession(view(['m1']))
    expect(result.warnings).toContainEqual({ code: 'meta-corrupt', subject: sessionId })
    await expect(stat(join(dir, 'manifest.json'))).rejects.toThrow()
    await expect(stat(join(dir, 'blobs'))).rejects.toThrow()
    await expect(stat(legacy)).resolves.toBeDefined()
  })

  it('propagates a discard failure and converges on retry', async () => {
    const dir = join(storeRoot, sessionId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), '{', 'utf8')
    await writeFile(join(dir, 'manifest.json'), '{"store":4,"checkpoints":[]}', 'utf8')
    rmControl.targetSuffix = 'meta.json'
    rmControl.failuresLeft = 1
    await expect(store.loadSession(view(['m1']))).rejects.toThrow('checkpoint store operation failed')
    expect(store.isLoaded(sessionId)).toBe(false)
    const result = await store.loadSession(view(['m1']))
    expect(result.warnings).toContainEqual({ code: 'meta-corrupt', subject: sessionId })
    expect(store.isLoaded(sessionId)).toBe(true)
    await expect(stat(join(dir, 'meta.json'))).rejects.toThrow()
  })

  it('propagates a discard failure on the meta-missing branch', async () => {
    const dir = join(storeRoot, sessionId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), '{"store":4,"checkpoints":[]}', 'utf8')
    rmControl.targetSuffix = 'manifest.json'
    rmControl.failuresLeft = 1
    await expect(store.loadSession(view(['m1']))).rejects.toThrow('checkpoint store operation failed')
    expect(store.isLoaded(sessionId)).toBe(false)
  })

  it('propagates a discard failure when meta is structurally invalid', async () => {
    const dir = join(storeRoot, sessionId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'meta.json'), '{"store":"v4","sessionFormat":4}', 'utf8')
    rmControl.targetSuffix = 'meta.json'
    rmControl.failuresLeft = 1
    await expect(store.loadSession(view(['m1']))).rejects.toThrow('checkpoint store operation failed')
    expect(store.isLoaded(sessionId)).toBe(false)
  })
})

describe('the pure-TypeScript store has no native availability gate', () => {
  it('loads and creates checkpoints with no addon present', async () => {
    const result = await store.loadSession(view(['m1']))
    expect(result.warnings).toEqual([])
    expect(store.isLoaded(sessionId)).toBe(true)
    await checkpoint(['m1'])
  })
})

describe('linked session directories', () => {
  it('refuses a session directory that is a symbolic link and deletes nothing outside the root', async () => {
    const outside = join(root, 'outside')
    await mkdir(join(outside, 'blobs'), { recursive: true })
    await mkdir(join(outside, 'checkpoints'), { recursive: true })
    await writeFile(join(outside, 'meta.json'), 'not json')
    await writeFile(join(outside, 'manifest.json'), 'SENTINEL')
    await writeFile(join(outside, 'blobs', 'keep.txt'), 'keep')
    await writeFile(join(outside, 'checkpoints', 'keep.txt'), 'keep')
    await mkdir(storeRoot, { recursive: true })
    let linked = true
    try {
      await symlink(outside, join(storeRoot, sessionId), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      linked = false
    }
    if (!linked) return

    const result = await store.loadSession(view(['m1']))
    expect(result.warnings).toContainEqual({ code: 'session-dir-link', subject: sessionId })
    expect(await readFile(join(outside, 'meta.json'), 'utf8')).toBe('not json')
    expect(await readFile(join(outside, 'manifest.json'), 'utf8')).toBe('SENTINEL')
    expect(await readFile(join(outside, 'blobs', 'keep.txt'), 'utf8')).toBe('keep')
    expect(await readFile(join(outside, 'checkpoints', 'keep.txt'), 'utf8')).toBe('keep')
    await expect(store.createCheckpoints(sessionId, 4, ['m1'])).rejects.toThrow('checkpoint store operation failed')
  })
})

describe('blob self-heal', () => {
  it('reinstalls a missing blob at the next checkpoint boundary', async () => {
    await store.loadSession(view(['m1', 'm2', 'm3']))
    await checkpoint(['m1'])
    const file = await touch('a.txt', 'one')
    const cap = await store.captureFirstTouch(sessionId, file)
    expect(cap.recorded).toBe(true)
    await checkpoint(['m2'])
    const row = (await readCheckpoint('m2')).files[file]!
    const blobPath = join(storeRoot, sessionId, 'blobs', row.blob!.slice(0, 2), row.blob!)
    await stat(blobPath)
    await rm(blobPath)
    await expect(stat(blobPath)).rejects.toThrow()

    await checkpoint(['m3'])
    await expect(stat(blobPath)).resolves.toBeDefined()
  })
})

describe('two store instances on one root', () => {
  it('sequential checkpoint creation from a second instance does not throw', async () => {
    const other = new SnapshotStore(storeRoot)
    await store.loadSession(view(['m1', 'm2']))
    await checkpoint(['m1'])
    await other.loadSession(view(['m1', 'm2']))
    await expect(other.createCheckpoints(sessionId, 4, ['m2'])).resolves.toEqual({ warnings: [] })
    const parsed = JSON.parse(await readFile(join(storeRoot, sessionId, 'manifest.json'), 'utf8')) as { checkpoints: unknown[] }
    expect(Array.isArray(parsed.checkpoints)).toBe(true)
  })
})
