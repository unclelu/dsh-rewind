/**
 * Retrying settings probe (EC-L12): a failed first load must not freeze the
 * mount; reads re-probe until the scope resolves, and early subscribers are
 * attached on first success.
 */
import { describe, expect, it } from 'vitest'
import { createSettingsProbe } from '../src/client/settings-probe.ts'

interface FakeScope { readonly id: number }

function harness(failuresBeforeReady: number) {
  const scope: FakeScope = { id: 1 }
  let loads = 0
  const attached: FakeScope[] = []
  const detached: FakeScope[] = []
  let notify: (() => void) | undefined
  const probe = createSettingsProbe<FakeScope>(
    () => {
      loads += 1
      if (loads <= failuresBeforeReady) throw new Error('not registered yet')
      return scope
    },
    (resolved, onNotify) => {
      attached.push(resolved)
      notify = onNotify
      return () => { detached.push(resolved) }
    },
  )
  return { probe, scope, attached, detached, loads: () => loads, fire: () => notify?.() }
}

describe('settings probe retry (EC-L12)', () => {
  it('re-probes on read until the scope resolves, then caches', () => {
    const h = harness(2)
    expect(h.probe.scope()).toBeUndefined()
    expect(h.probe.scope()).toBeUndefined()
    expect(h.probe.scope()).toBe(h.scope)
    expect(h.probe.scope()).toBe(h.scope)
    expect(h.loads()).toBe(3)
  })

  it('attaches early subscribers on first success and forwards changes', () => {
    const h = harness(1)
    let calls = 0
    h.probe.subscribe(() => { calls += 1 })
    expect(h.attached).toEqual([])
    h.fire()
    expect(calls).toBe(0)
    expect(h.probe.scope()).toBe(h.scope)
    expect(h.attached).toEqual([h.scope])
    h.fire()
    h.fire()
    expect(calls).toBe(2)
  })

  it('attaches immediately when subscribing after resolution', () => {
    const h = harness(0)
    expect(h.probe.scope()).toBe(h.scope)
    let calls = 0
    h.probe.subscribe(() => { calls += 1 })
    expect(h.attached).toEqual([h.scope])
    h.fire()
    expect(calls).toBe(1)
  })

  it('detaches the host subscription when the last listener leaves, and re-attaches on resubscribe', () => {
    const h = harness(0)
    const off1 = h.probe.subscribe(() => {})
    const off2 = h.probe.subscribe(() => {})
    off1()
    expect(h.detached).toEqual([])
    off2()
    expect(h.detached).toEqual([h.scope])
    h.probe.subscribe(() => {})
    expect(h.attached).toEqual([h.scope, h.scope])
  })
})
