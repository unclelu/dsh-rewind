/**
 * Filesystem primitives for the pure-TS checkpoint store.
 *
 * Ported function-by-function from the former Rust core's `fs.rs`, keeping
 * its invariants: temp+rename atomic writes (tiered fsync, see
 * {@link atomicWriteJson}), symlink guards via
 * `lstat`, parent location pins via realpath, and Windows verbatim-prefix
 * handling. Paths surface as strings exactly as Node presents them.
 *
 * @module dsh-rewind/store/fs
 */

import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, chmod } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import * as path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Stats } from 'node:fs'
import { constants as fsConstants } from 'node:fs'

const P = path

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === 'ENOENT'
}

/** Byte-order (UTF-8) comparison, matching the Rust core's `compare_utf8`. */
export function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

/** Parent directory of a path; empty parent becomes `.` (Rust `parent_dir`). */
function parentDirOf(p: string): string {
  const parent = P.dirname(p)
  return parent.length === 0 ? '.' : parent
}

/**
 * Lexical normalization (port of Rust `normalize_lexical`): resolve `.` and
 * `..` segment-wise without touching the filesystem.
 */
export function lexicalNormalize(p: string): string {
  const parsed = P.parse(p)
  const isAbsolute = parsed.root.length > 0
  const segments = p.slice(parsed.root.length).split(/[\\/]+/)
  const out: string[] = []
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.') continue
    if (segment === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop()
      } else if (!isAbsolute) {
        out.push('..')
      }
      continue
    }
    out.push(segment)
  }
  const joined = out.join(P.sep)
  if (parsed.root.length > 0) {
    return joined.length === 0 ? parsed.root : parsed.root + joined
  }
  return joined.length === 0 ? '.' : joined
}

/** Absolute + lexically normalized path; null when it cannot be absolutized. */
export function absoluteNormalized(p: string): string | null {
  try {
    return lexicalNormalize(P.resolve(p))
  } catch {
    return null
  }
}

/** Strip Windows verbatim prefixes (`\\?\`, `\\?\UNC\`) from a realpath. */
function stripVerbatim(p: string): string {
  if (process.platform !== 'win32') return p
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`
  if (p.startsWith('\\\\?\\')) return p.slice(4)
  if (p.startsWith('\\\\.\\UNC\\')) return `\\\\${p.slice(8)}`
  if (p.startsWith('\\\\.\\')) return p.slice(4)
  return p
}

/** `fs.realpath` with verbatim prefixes stripped. */
export async function realpathOf(p: string): Promise<string> {
  return stripVerbatim(await realpath(p))
}

/** Nearest existing ancestor of `dir` (inclusive), or null at the root. */
export async function nearestExistingAncestor(dir: string): Promise<string | null> {
  let current = dir
  for (;;) {
    try {
      await lstat(current)
      return current
    } catch {
      // keep walking up
    }
    const parent = parentDirOf(current)
    if (parent === current) return null
    current = parent
  }
}

/** Component-wise prefix strip; Windows compares case-insensitively. */
function stripPrefixPaths(base: string, target: string): string | null {
  const baseParts = base.split(/[\\/]+/).filter(s => s.length > 0)
  const targetParts = target.split(/[\\/]+/).filter(s => s.length > 0)
  if (targetParts.length < baseParts.length) return null
  for (let i = 0; i < baseParts.length; i += 1) {
    const equal = process.platform === 'win32'
      ? baseParts[i]!.toLowerCase() === targetParts[i]!.toLowerCase()
      : baseParts[i] === targetParts[i]
    if (!equal) return null
  }
  return targetParts.slice(baseParts.length).join(P.sep)
}

/**
 * Location pin for a file: the realpath of its parent directory, falling
 * back to the nearest surviving ancestor plus the missing segments.
 */
export async function locationPin(filePath: string): Promise<string | null> {
  const dir = parentDirOf(filePath)
  try {
    return await realpathOf(dir)
  } catch (error) {
    if (!isEnoent(error)) return null
  }
  const ancestor = await nearestExistingAncestor(dir)
  if (ancestor === null) return null
  let real: string
  try {
    real = await realpathOf(ancestor)
  } catch {
    return null
  }
  const dirAbs = absoluteNormalized(dir)
  const ancestorAbs = absoluteNormalized(ancestor)
  if (dirAbs === null || ancestorAbs === null) return null
  const relative = stripPrefixPaths(ancestorAbs, dirAbs)
  if (relative === null) return null
  return lexicalNormalize(P.join(real, relative))
}

/**
 * Whether a file's parent still matches the recorded location pin. The
 * current pin is recomputed with locationPin (a missing chain is rebuilt
 * from its nearest surviving ancestor) and must equal the recorded pin
 * exactly, so a chain repointed at an ancestor no longer slips through.
 */
export async function parentStillMatches(filePath: string, recorded: string | null | undefined): Promise<boolean> {
  if (recorded === undefined || recorded === null || recorded.length === 0) return false
  const current = await locationPin(filePath)
  if (current === null) return false
  const currentAbs = absoluteNormalized(current)
  const recordedAbs = absoluteNormalized(recorded)
  return currentAbs !== null && recordedAbs !== null && currentAbs === recordedAbs
}

/**
 * Resolve `segments` under `base` to a pinned absolute path, or null when
 * the result would escape `base` through a symlink (audit HS-H1). The
 * nearest existing ancestor is realpath-resolved and must stay inside the
 * realpath of `base`; segments below that ancestor do not exist yet, so
 * they cannot hide a link. Store-root deletion/write channels go through
 * this pin so nothing is ever removed outside the root.
 */
export async function resolvePinned(base: string, ...segments: string[]): Promise<string | null> {
  const baseAbs = absoluteNormalized(base)
  if (baseAbs === null) return null
  const lexical = absoluteNormalized(P.join(baseAbs, ...segments))
  if (lexical === null) return null
  if (stripPrefixPaths(baseAbs, lexical) === null) return null
  let baseReal: string
  try {
    baseReal = await realpathOf(base)
  } catch {
    return null
  }
  const ancestor = await nearestExistingAncestor(lexical)
  if (ancestor === null) return null
  let ancestorReal: string
  try {
    ancestorReal = await realpathOf(ancestor)
  } catch {
    return null
  }
  if (stripPrefixPaths(baseReal, ancestorReal) === null) return null
  const ancestorAbs = absoluteNormalized(ancestor)
  if (ancestorAbs === null) return null
  const rel = stripPrefixPaths(ancestorAbs, lexical)
  if (rel === null) return null
  return rel.length === 0 ? ancestorReal : lexicalNormalize(P.join(ancestorReal, rel))
}

/**
 * Whether a path is trackable as a regular file: a regular file with exactly
 * one hard link. (Probed on Windows: Node `lstat().nlink` is populated and
 * reflects hard links, so no platform fallback is needed.)
 */
export function isTrackableFile(stats: Stats): boolean {
  return stats.isFile() && stats.nlink === 1
}

/**
 * Whether restoring onto this path would be unsafe: the target exists but is
 * not a trackable regular file (symlink, directory, special file), or its
 * lstat fails for a reason other than ENOENT.
 */
export async function isUnsafeTarget(p: string): Promise<boolean> {
  try {
    const stats = await lstat(p)
    return !isTrackableFile(stats)
  } catch (error) {
    return !isEnoent(error)
  }
}

/** Permission bits of a stat result (port of Rust `mode_of`). */
export function modeOf(stats: Stats): number {
  if (process.platform === 'win32') {
    return (stats.mode & 0o200) === 0 ? 0o444 : 0o666
  }
  return stats.mode & 0o7777
}

/** Best-effort chmod; every failure is swallowed (port of `chmod_best_effort`). */
export async function chmodBestEffort(p: string, mode: number): Promise<void> {
  try {
    if (process.platform === 'win32') {
      await stat(p)
      await chmod(p, (mode & 0o200) === 0 ? 0o444 : 0o666)
    } else {
      await chmod(p, mode)
    }
  } catch {
    // best effort by design
  }
}

/** Remove a file (or symlink itself); ENOENT tolerated, directories rejected. */
export async function removeFileForce(p: string): Promise<void> {
  let stats: Stats
  try {
    stats = await lstat(p)
  } catch (error) {
    if (isEnoent(error)) return
    throw error
  }
  if (stats.isDirectory()) {
    throw Object.assign(new Error('Is a directory'), { code: 'EISDIR' })
  }
  await rm(p, { force: false })
}

/** Remove a path; directories need `recursive`. ENOENT tolerated. */
export async function removePathForce(p: string, recursive: boolean): Promise<void> {
  let stats: Stats
  try {
    stats = await lstat(p)
  } catch (error) {
    if (isEnoent(error)) return
    throw error
  }
  if (stats.isDirectory()) {
    if (!recursive) throw Object.assign(new Error('Is a directory'), { code: 'EISDIR' })
    await rm(p, { recursive: true, force: true })
    return
  }
  await rm(p, { force: false })
}

/** Durability options for {@link atomicWriteJson}. */
export interface AtomicWriteOptions {
  /** Sync the temp file before rename (default `true`). */
  readonly fsync?: boolean
  /** Observability seam fired after each sync a test may count. */
  readonly onSync?: (kind: 'file' | 'dir') => void
}

/**
 * Atomic JSON write: fresh temp in the same directory, sync (unless
 * disabled), then rename over. Tiered durability: the file sync always
 * applies when enabled; the parent-directory sync (which makes the rename
 * itself durable) runs only on POSIX, where it has a defined meaning — on
 * Windows only file sync + rename is promised. Directory-sync failures are
 * swallowed (some filesystems reject them); the file tier still holds.
 */
export async function atomicWriteJson(file: string, json: string, opts: AtomicWriteOptions = {}): Promise<void> {
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const sync = opts.fsync !== false
  const handle = await open(temp, 'wx')
  try {
    await handle.writeFile(json, 'utf8')
    if (sync) {
      await handle.sync()
      opts.onSync?.('file')
    }
  } finally {
    await handle.close()
  }
  // On Windows a rename over an existing target can transiently fail with
  // EPERM while a concurrent writer renames onto the same file. The temp
  // name is unique, so retrying the rename is safe.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file)
      break
    } catch (error) {
      const code = errorCode(error)
      if (attempt >= 9 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
      await new Promise(resolve => setTimeout(resolve, 5 + attempt * 5))
    }
  }
  if (sync && process.platform !== 'win32') {
    try {
      const dirHandle = await open(P.dirname(file), 'r')
      try {
        await dirHandle.sync()
        opts.onSync?.('dir')
      } finally {
        await dirHandle.close()
      }
    } catch {
      // Directory sync is unsupported on some filesystems; file tier holds.
    }
  }
}

/** Recursive directory size + last-active mtime; `.tmp` entries skipped, errors silent. */
export async function dirSizeAndLastActive(dir: string): Promise<{ size: number; lastActiveMs: number }> {
  let size = 0
  let lastActiveMs = 0
  const stack: string[] = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let stats: Stats
    try {
      stats = await lstat(current)
    } catch {
      continue
    }
    if (stats.mtimeMs > lastActiveMs) lastActiveMs = stats.mtimeMs
    if (!stats.isDirectory()) {
      size += stats.size
      continue
    }
    let entries: string[]
    try {
      entries = await readdir(current)
    } catch {
      continue
    }
    for (const name of entries) {
      if (name.endsWith('.tmp')) continue
      stack.push(P.join(current, name))
    }
  }
  return { size, lastActiveMs }
}

/** Thrown when a capture copy exceeds the per-file byte cap mid-stream. */
export class OverCapError extends Error {
  readonly code = 'oversized'

  constructor(message = 'file exceeds the maximum tracked size') {
    super(message)
    this.name = 'OverCapError'
  }
}

export interface CopyHashResult {
  readonly hash: string
  readonly size: number
  readonly mtimeMs: number
  readonly mode: number
}

/**
 * Stream-copy `source` to `destTemp` (opened exclusively) while computing
 * its sha256; aborts with {@link OverCapError} as soon as a positive
 * `maxFileBytes` is exceeded. The temp file is removed on any failure.
 * `mtimeMs`/`mode` come from a stat taken before copying.
 */
export async function copyWithHash(source: string, destTemp: string, maxFileBytes: number): Promise<CopyHashResult> {
  const before = await stat(source)
  const hash = createHash('sha256')
  let size = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length
      if (maxFileBytes > 0 && size > maxFileBytes) {
        callback(new OverCapError())
        return
      }
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  try {
    await pipeline(createReadStream(source), counter, createWriteStream(destTemp, { flags: 'wx' }))
  } catch (error) {
    try {
      await removeFileForce(destTemp)
    } catch {
      // already gone or unremovable; the original error matters more
    }
    throw error
  }
  return { hash: hash.digest('hex'), size, mtimeMs: before.mtimeMs, mode: modeOf(before) }
}

/**
 * The blob verification channel: true only when the blob at `path` is a
 * regular file whose size equals `expectedSize` and whose sha256 equals
 * `expectedHash`. Size is checked before any hashing, so a wrong-size or
 * missing blob costs no content read.
 */
export async function verifyBlob(path: string, expectedHash: string, expectedSize: number): Promise<boolean> {
  let stats: Stats
  try {
    stats = await stat(path)
  } catch {
    return false
  }
  if (!stats.isFile() || stats.size !== expectedSize) return false
  try {
    return await hashFile(path) === expectedHash
  } catch {
    return false
  }
}

/** Streaming sha256 hex of a file's contents. */
export async function hashFile(p: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(p), hash)
  return hash.digest('hex')
}

/**
 * Exclusive copy onto `destTemp`, which the caller must pass as a fresh,
 * unpredictable path that does not exist yet: nothing is unlinked first,
 * so a planted entry at a predictable temp path is never deleted or
 * written through (audit HS-L2). A partial file left by our own failed
 * reflink attempt below is removed before the plain-copy retry.
 * Tries reflink (`COPYFILE_FICLONE`) and falls back to a plain copy.
 * Returns the number of bytes copied.
 */
export async function copyExclusive(source: string, destTemp: string): Promise<number> {
  try {
    await copyFile(source, destTemp, fsConstants.COPYFILE_FICLONE | fsConstants.COPYFILE_EXCL)
  } catch {
    await removeFileForce(destTemp)
    await copyFile(source, destTemp, fsConstants.COPYFILE_EXCL)
  }
  const stats = await stat(destTemp)
  return stats.size
}

/** Read a file as UTF-8 text, or null when it does not exist. */
export async function readTextIfExists(p: string): Promise<string | null> {
  try {
    return await readFile(p, 'utf8')
  } catch (error) {
    if (isEnoent(error)) return null
    throw error
  }
}

/** Ensure a directory exists (recursive); used for store subdirectories. */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}
