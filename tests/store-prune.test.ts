/**
 * `pruneStale` tests: stale session-directory sweeping by last-active time,
 * the keep-active exemption, dry runs, invalid-age rejection, and the `.tmp`
 * name skip. Everything runs against real files under a temporary directory.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SnapshotStore } from '../src/store/index.ts'

let root: string
let storeRoot: string
let store: SnapshotStore

const OLD_DAYS = 40
const HASH = 'cd'.repeat(32)

/** Back-date a whole tree bottom-up so every entry's mtime is `t`. */
async function utimeTree(dir: string, t: Date): Promise<void> {
  for (const name of await readdir(dir)) {
    const path = join(dir, name)
    try {
      await utimeTree(path, t)
    } catch {
      // leaf file: utime below
    }
    await utimes(path, t, t).catch(() => undefined)
  }
  await utimes(dir, t, t).catch(() => undefined)
}

/** Seed one v4 session directory; back-date it when `ageDays > 0`. */
async function seedSession(id: string, ageDays: number): Promise<string> {
  const dir = join(storeRoot, id)
  const blobsDir = join(dir, 'blobs', 'ab')
  await mkdir(blobsDir, { recursive: true })
  await writeFile(join(blobsDir, HASH), 'blob-data')
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ store: 4, sessionFormat: 4 }))
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      store: 4,
      sessionFormat: 4,
      checkpoints: [{
        messageId: 'm1',
        time: 1,
        files: { '/workspace/a.txt': { v: 1, blob: HASH, size: 9, mode: 0o644, parent: null, mtimeMs: 1 } },
      }],
    }),
  )
  if (ageDays > 0) await utimeTree(dir, new Date(Date.now() - ageDays * 86_400_000))
  return dir
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-rewind-prune-'))
  storeRoot = join(root, 'store')
  store = new SnapshotStore(storeRoot)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('pruneStale', () => {
  it('dry run reports the stale session without deleting anything', async () => {
    const fresh = await seedSession('fresh-session', 0)
    const old = await seedSession('old-session', OLD_DAYS)
    const active = await seedSession('active-session', OLD_DAYS)

    const report = await store.pruneStale({ keepActiveId: 'active-session', maxAgeDays: 30, dryRun: true })

    expect(report).toMatchObject({ scanned: 3, deleted: 1, kept: 1, skippedActive: 1, dryRun: true })
    expect(report.freedBytes).toBeGreaterThan(0)
    expect(report.remainingBytes).toBeGreaterThan(0)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(old)).toBe(true)
    expect(existsSync(active)).toBe(true)
  })

  it('deletes only the stale session and forgets its in-memory state', async () => {
    const fresh = await seedSession('fresh-session', 0)
    const old = await seedSession('old-session', OLD_DAYS)
    const active = await seedSession('active-session', OLD_DAYS)

    await store.loadSession({ id: 'old-session', version: 4, messageIds: ['m1'] })
    expect(store.isLoaded('old-session')).toBe(true)
    // Loading may touch the tree (GC); restore the back-dated mtimes.
    await utimeTree(old, new Date(Date.now() - OLD_DAYS * 86_400_000))

    const report = await store.pruneStale({ keepActiveId: 'active-session', maxAgeDays: 30 })

    expect(report).toMatchObject({ scanned: 3, deleted: 1, kept: 1, skippedActive: 1, dryRun: false })
    expect(report.freedBytes).toBeGreaterThan(0)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(active)).toBe(true)
    expect(store.isLoaded('old-session')).toBe(false)
  })

  it('rejects non-positive and non-finite maxAgeDays with RangeError', async () => {
    await expect(store.pruneStale({ maxAgeDays: 0 })).rejects.toBeInstanceOf(RangeError)
    await expect(store.pruneStale({ maxAgeDays: -1 })).rejects.toBeInstanceOf(RangeError)
    await expect(store.pruneStale({ maxAgeDays: Number.NaN })).rejects.toBeInstanceOf(RangeError)
    await expect(store.pruneStale({ maxAgeDays: Number.POSITIVE_INFINITY })).rejects.toBeInstanceOf(RangeError)
    await expect(store.pruneStale({ maxAgeDays: 1.5 })).rejects.toBeInstanceOf(RangeError)
  })

  it('does not count or delete directories whose name ends in .tmp', async () => {
    await seedSession('fresh-session', 0)
    const tmpDir = join(storeRoot, 'stale.tmp')
    await mkdir(tmpDir, { recursive: true })
    await writeFile(join(tmpDir, 'leftover'), 'x')
    await utimeTree(tmpDir, new Date(Date.now() - OLD_DAYS * 86_400_000))

    const report = await store.pruneStale({ maxAgeDays: 30 })

    expect(report.scanned).toBe(1)
    expect(report.deleted).toBe(0)
    expect(existsSync(tmpDir)).toBe(true)
  })

  it('never deletes foreign directories in the root (ownership predicate)', async () => {
    const old = new Date(Date.now() - OLD_DAYS * 86_400_000)
    const plain = join(storeRoot, 'someone-elses-dir')
    await mkdir(plain, { recursive: true })
    await writeFile(join(plain, 'keep.txt'), 'do not touch')
    await utimeTree(plain, old)
    const wrongFormat = join(storeRoot, 'old-format-session')
    await mkdir(wrongFormat, { recursive: true })
    await writeFile(join(wrongFormat, 'meta.json'), JSON.stringify({ store: 3, sessionFormat: 3 }))
    await writeFile(join(wrongFormat, 'data'), 'do not touch')
    await utimeTree(wrongFormat, old)
    const owned = await seedSession('old-owned', OLD_DAYS)

    const report = await store.pruneStale({ maxAgeDays: 30 })

    expect(report.deleted).toBe(1)
    expect(existsSync(plain)).toBe(true)
    expect(existsSync(wrongFormat)).toBe(true)
    expect(existsSync(owned)).toBe(false)
  })

  it('deletes nothing while the root marker names a newer format', async () => {
    const owned = await seedSession('old-owned', OLD_DAYS)
    await mkdir(storeRoot, { recursive: true })
    await writeFile(join(storeRoot, 'store-owned.json'), JSON.stringify({ store: 99 }))

    const report = await store.pruneStale({ maxAgeDays: 30 })

    expect(report.deleted).toBe(0)
    expect(existsSync(owned)).toBe(true)
  })

  it('backfills the root ownership marker on a successful load', async () => {
    await seedSession('some-session', 0)
    // A codec-valid manifest (parent must be a string when present).
    await writeFile(
      join(storeRoot, 'some-session', 'manifest.json'),
      JSON.stringify({
        store: 4,
        checkpoints: [{
          messageId: 'm1', time: 1,
          files: { '/workspace/a.txt': { v: 1, blob: HASH, size: 9, mode: 0o644, parent: '/workspace', mtimeMs: 1 } },
        }],
      }),
    )
    expect(existsSync(join(storeRoot, 'store-owned.json'))).toBe(false)

    await store.loadSession({ id: 'some-session', version: 4, messageIds: ['m1'] })

    const marker = JSON.parse(await readFile(join(storeRoot, 'store-owned.json'), 'utf8')) as unknown
    expect(marker).toEqual({ store: 4 })
  })

  it('reports zeros for a missing store root', async () => {
    const missing = new SnapshotStore(join(root, 'no-such-dir'))
    await expect(missing.pruneStale({ maxAgeDays: 30 })).resolves.toEqual({
      scanned: 0,
      deleted: 0,
      freedBytes: 0,
      kept: 0,
      remainingBytes: 0,
      skippedActive: 0,
      skippedForeign: 0,
      failed: 0,
      aborted: false,
      dryRun: false,
    })
  })
})
