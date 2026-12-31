/**
 * Contract-code copy completeness (T10.1): every engine failure code maps to
 * a dictionary key present in every shipped locale, and no code except
 * `internal` itself falls into the generic internal bucket. The route-only
 * codes (`bad-request`, `session-not-found`) carry their own copy too: a
 * session that closes mid-flight must not collapse into the generic hint.
 */
import { describe, expect, it } from 'vitest'
import { availabilityKey, contractErrorKey } from '../src/client/errors.ts'
import { CLIENT_DICTS } from '../src/client/locales.ts'

const CONTRACT_CODES = [
  'bad-request',
  'session-not-found',
  'target-missing',
  'not-on-surface',
  'head-changed',
  'turn-running',
  'commit-in-flight',
  'internal',
] as const

const AVAILABILITY_REASONS = ['no-checkpoint', 'store-unsupported', 'store-unavailable'] as const

describe('contract error copy', () => {
  it('maps every engine code to a key present in every locale', () => {
    for (const code of CONTRACT_CODES) {
      const key = contractErrorKey(code)
      if (code !== 'internal') expect(key, code).not.toBe('error.internal')
      for (const [lang, dict] of Object.entries(CLIENT_DICTS)) {
        expect(key in dict, `${lang} is missing ${key}`).toBe(true)
      }
    }
  })

  it('maps the client timeout pseudo-code to its own key in every locale', () => {
    const key = contractErrorKey('timeout')
    expect(key).not.toBe('error.internal')
    for (const [lang, dict] of Object.entries(CLIENT_DICTS)) {
      expect(key in dict, `${lang} is missing ${key}`).toBe(true)
    }
  })

  it('maps every availability reason to a reason-specific key', () => {
    for (const reason of AVAILABILITY_REASONS) {
      const key = availabilityKey(reason)
      expect(key, reason).not.toBe('files.unavailable')
      for (const [lang, dict] of Object.entries(CLIENT_DICTS)) {
        expect(key in dict, `${lang} is missing ${key}`).toBe(true)
      }
    }
  })

  it('carries the retract-failure hint in every locale (EC-L10)', () => {
    for (const [lang, dict] of Object.entries(CLIENT_DICTS)) {
      expect('retract.failed' in dict, `${lang} is missing retract.failed`).toBe(true)
    }
  })
})
