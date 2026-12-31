import { expect, it } from 'vitest'
import { formatStoreWarning } from '../src/store-warnings.ts'
import type { StoreWarning } from '../src/store/index.ts'

it('renders a known store warning', () => {
  expect(formatStoreWarning({ code: 'meta-missing', subject: 's1' }))
    .toBe('checkpoint metadata missing for s1; discarded new storage')
})

it('renders the quarantine and refusal warnings', () => {
  expect(formatStoreWarning({ code: 'checkpoint-quarantined', subject: 's1', detail: '1 checkpoint(s) rejected' }))
    .toBe('checkpoint storage for s1 partially quarantined: 1 checkpoint(s) rejected')
  expect(formatStoreWarning({ code: 'store-refused', subject: 's1', detail: 'root marker unreadable or newer' }))
    .toBe('checkpoint storage for s1 refused: root marker unreadable or newer')
})

it('falls back for an unknown warning code instead of throwing', () => {
  const warning = { code: 'future-code' as StoreWarning['code'], subject: 'p', detail: 'why' }
  expect(formatStoreWarning(warning)).toBe('checkpoint warning future-code for p: why')
})
