import { describe, expect, it } from 'vitest'
import {
  blobRelPath,
  parseManifest,
  parseMeta,
  safeSessionId,
  serializeManifest,
  serializeMeta,
  type Manifest,
} from '../src/store/manifest.ts'

describe('manifest codec', () => {
  it('round-trips meta and manifest', () => {
    const meta = { store: 4, sessionFormat: 7 }
    expect(parseMeta(JSON.parse(serializeMeta(meta)))).toEqual(meta)
    const m: Manifest = {
      store: 4,
      checkpoints: [
        {
          messageId: 'm1',
          time: 3,
          files: {
            '/ws/a.txt': { v: 1, blob: 'a'.repeat(64), size: 5, mode: 0o644, mtimeMs: 9 },
            '/ws/gone.txt': { v: 2, blob: null },
          },
        },
      ],
    }
    expect(parseManifest(JSON.parse(serializeManifest(m)))).toEqual(m)
  })

  it('rejects invalid shapes', () => {
    expect(parseMeta({ store: 4.5, sessionFormat: 4 })).toBeNull()
    expect(parseMeta({ store: 0, sessionFormat: 4 })).toBeNull()
    expect(parseMeta(null)).toBeNull()
    expect(parseManifest({ store: 3, checkpoints: [] })).toBeNull()
    expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { 'rel/path': { v: 1, blob: null } } }] })).toBeNull()
    expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { '/w/a': { v: 1, blob: 'XYZ', size: 1 } } }] })).toBeNull()
    expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { '/w/a': { v: 1, blob: null, size: 3 } } }] })).toBeNull()
    expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { '/w/a': { v: 1, blob: 'b'.repeat(64) } } }] })).toBeNull()
    expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { '/w/a': { v: 1, blob: 'b'.repeat(64), size: 1, mode: 0o10000 } } }] })).toBeNull()
    expect(parseManifest({ store: 4, checkpoints: [{ messageId: '', time: 0, files: {} }] })).toBeNull()
    expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: -1, files: {} }] })).toBeNull()
  })

  it('sanitizes ids by replacing illegal UTF-16 code units', () => {
    expect(safeSessionId('a/b')).toBe('a_b')
    expect(safeSessionId('会')).toBe('_')
    expect(safeSessionId('😀')).toBe('__')
    expect(safeSessionId('..')).toBe('session')
    expect(safeSessionId('')).toBe('session')
    expect(safeSessionId('ok-id_1.2')).toBe('ok-id_1.2')
  })

  it('shards blob paths by the first two hex chars', () => {
    const hash = 'ab'.padEnd(64, 'c')
    expect(blobRelPath(hash)).toBe(`blobs/ab/${hash}`)
  })
})
