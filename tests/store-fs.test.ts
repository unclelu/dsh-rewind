import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OverCapError,
  atomicWriteJson,
  compareUtf8,
  copyExclusive,
  copyWithHash,
  dirSizeAndLastActive,
  isTrackableFile,
  isUnsafeTarget,
  lexicalNormalize,
  locationPin,
  parentStillMatches,
  realpathOf,
} from '../src/store/fs.ts'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'rewind-fs-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function trySymlink(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link)
    return true
  } catch {
    return false
  }
}

describe('store fs primitives', () => {
  it('atomicWriteJson replaces content and leaves no temp behind', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'data.json')
    await atomicWriteJson(file, '{"a":1}')
    await atomicWriteJson(file, '{"a":2}')
    expect(await readFile(file, 'utf8')).toBe('{"a":2}')
    await expect(lstat(`${file}.tmp`)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('atomicWriteJson does not follow a symlink planted at the temp path', async () => {
    const dir = await tempDir()
    const victim = path.join(dir, 'victim.txt')
    await writeFile(victim, 'keep me')
    const file = path.join(dir, 'data.json')
    if (!(await trySymlink(victim, `${file}.tmp`))) return
    await atomicWriteJson(file, '{"a":1}')
    expect(await readFile(victim, 'utf8')).toBe('keep me')
    expect(await readFile(file, 'utf8')).toBe('{"a":1}')
  })

  it('atomicWriteJson concurrent writers on one file all resolve and leave no temp', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'data.json')
    await Promise.all(Array.from({ length: 8 }, (_, i) => atomicWriteJson(file, `{"i":${i}}`)))
    const content = JSON.parse(await readFile(file, 'utf8')) as { i: number }
    expect(content.i).toBeGreaterThanOrEqual(0)
    expect(content.i).toBeLessThan(8)
    const leftovers = (await readdir(dir)).filter(name => name.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })

  it('lexicalNormalize resolves dot segments without touching the filesystem', () => {
    const dir = path.join(path.parse(process.cwd()).root, 'a', 'b')
    expect(lexicalNormalize(path.join(dir, 'sub', '..', 'file.txt'))).toBe(path.join(dir, 'file.txt'))
    expect(lexicalNormalize(path.join(dir, '.', 'file.txt'))).toBe(path.join(dir, 'file.txt'))
  })

  it('locationPin resolves the parent, and missing chains under the nearest survivor', async () => {
    const dir = await tempDir()
    const real = await realpathOf(dir)
    await mkdir(path.join(dir, 'sub'), { recursive: true })
    expect(await locationPin(path.join(dir, 'sub', 'f.txt'))).toBe(path.join(real, 'sub'))
    expect(await locationPin(path.join(dir, 'missing', 'deep', 'f.txt'))).toBe(path.join(real, 'missing', 'deep'))
  })

  it('parentStillMatches accepts the recorded pin and strictly-inside survivors only', async () => {
    const dir = await tempDir()
    const real = await realpathOf(dir)
    const pin = path.join(real, 'a', 'b')
    await mkdir(path.join(dir, 'a', 'b'), { recursive: true })
    const file = path.join(dir, 'a', 'b', 'f.txt')
    expect(await parentStillMatches(file, pin)).toBe(true)
    expect(await parentStillMatches(file, path.join(real, 'elsewhere'))).toBe(false)
    expect(await parentStillMatches(file, '')).toBe(false)
    expect(await parentStillMatches(file, null)).toBe(false)
    await rm(path.join(dir, 'a', 'b'), { recursive: true, force: true })
    expect(await parentStillMatches(file, pin)).toBe(true)
    expect(await parentStillMatches(file, path.join(real, 'a'))).toBe(false)
  })

  it('parentStillMatches rejects a missing parent chain repointed at an ancestor', async () => {
    const dir = await tempDir()
    const real = await realpathOf(dir)
    const file = path.join(dir, 'x', '.ssh', 'authorized_keys')
    await mkdir(path.join(dir, 'x', '.ssh'), { recursive: true })
    const pin = await locationPin(file)
    expect(pin).toBe(path.join(real, 'x', '.ssh'))
    await rm(path.join(dir, 'x'), { recursive: true, force: true })
    if (!await trySymlink(dir, path.join(dir, 'x'))) return
    // The missing chain now resolves through the symlink to the ancestor
    // itself; the reconstructed pin must not be treated as the recorded one.
    expect(await locationPin(file)).toBe(path.join(real, '.ssh'))
    expect(await parentStillMatches(file, pin)).toBe(false)
  })

  it('copyWithHash hashes in one pass and aborts past the cap', async () => {
    const dir = await tempDir()
    const source = path.join(dir, 'src.txt')
    await writeFile(source, 'hello world')
    const dest = path.join(dir, 'copy.txt')
    const result = await copyWithHash(source, dest, 1024)
    expect(result.hash).toBe(createHash('sha256').update('hello world').digest('hex'))
    expect(result.size).toBe(11)
    expect(await readFile(dest, 'utf8')).toBe('hello world')

    const dest2 = path.join(dir, 'copy2.txt')
    await expect(copyWithHash(source, dest2, 4)).rejects.toBeInstanceOf(OverCapError)
    await expect(lstat(dest2)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('copyExclusive replaces a symlink at the destination without writing through it', async () => {
    const dir = await tempDir()
    const source = path.join(dir, 'src.txt')
    await writeFile(source, 'payload')
    const victim = path.join(dir, 'victim.txt')
    await writeFile(victim, 'keep me')
    const dest = path.join(dir, 'dest.txt')
    if (!(await trySymlink(victim, dest))) return
    const copied = await copyExclusive(source, dest)
    expect(copied).toBe(7)
    expect(await readFile(victim, 'utf8')).toBe('keep me')
    expect(await readFile(dest, 'utf8')).toBe('payload')
    expect((await lstat(dest)).isSymbolicLink()).toBe(false)
  })

  it('compareUtf8 orders by UTF-8 bytes', () => {
    const values = ['b', 'ä', 'a']
    expect(values.sort(compareUtf8)).toEqual(['a', 'b', 'ä'])
    expect(compareUtf8('a', 'a')).toBe(0)
  })

  it('dirSizeAndLastActive skips .tmp entries', async () => {
    const dir = await tempDir()
    await writeFile(path.join(dir, 'real.txt'), '1234567890')
    await writeFile(path.join(dir, 'scratch.tmp'), 'x'.repeat(999))
    const { size, lastActiveMs } = await dirSizeAndLastActive(dir)
    expect(size).toBe(10)
    expect(lastActiveMs).toBeGreaterThan(0)
  })

  it('isTrackableFile / isUnsafeTarget classify files, symlinks and missing paths', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'f.txt')
    await writeFile(file, 'x')
    expect(isTrackableFile(await lstat(file))).toBe(true)
    expect(await isUnsafeTarget(file)).toBe(false)
    expect(await isUnsafeTarget(path.join(dir, 'missing.txt'))).toBe(false)
    expect(await isUnsafeTarget(dir)).toBe(true)
    const link = path.join(dir, 'link.txt')
    if (await trySymlink(file, link)) {
      expect(await isUnsafeTarget(link)).toBe(true)
    }
  })
})
