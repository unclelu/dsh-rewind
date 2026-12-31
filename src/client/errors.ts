/**
 * Contract-code copy mapping: the transport returns stable codes, the client
 * localizes them through its own dictionaries. Unknown codes are failures, never
 * successes, and fall back to the generic internal message.
 *
 * @module dsh-rewind/client/errors
 */

import type { RewindKey } from './locales.ts'

/** The dictionary key for one contract failure code. */
export function contractErrorKey(code: string): RewindKey {
  switch (code) {
    case 'bad-request': return 'error.bad-request'
    case 'session-not-found': return 'error.session-not-found'
    case 'head-changed': return 'error.head-changed'
    case 'turn-running': return 'error.turn-running'
    case 'commit-in-flight': return 'error.commit-in-flight'
    case 'target-missing': return 'error.target-missing'
    case 'not-on-surface': return 'error.not-on-surface'
    // Client-only pseudo-code for a transport timeout whose outcome is
    // unknown locally; never a wire code.
    case 'timeout': return 'error.timeout-unknown'
    default: return 'error.internal'
  }
}

/** The dictionary key for one file-effect availability reason. */
export function availabilityKey(reason: string): RewindKey {
  switch (reason) {
    case 'no-checkpoint': return 'files.unavailable.no-checkpoint'
    case 'store-unsupported': return 'files.unavailable.store-unsupported'
    case 'store-unavailable': return 'files.unavailable.store-unavailable'
    default: return 'files.unavailable'
  }
}
