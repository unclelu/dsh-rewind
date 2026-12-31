/**
 * Retrying settings-scope probe (remediation T11 / EC-L12).
 *
 * The host settings form may not be registered when the client mounts, so a
 * one-shot probe that caches a failure freezes the mount on defaults for its
 * whole lifetime. This probe re-runs its load on every read until the scope
 * resolves, then caches it; subscribers registered before resolution are
 * attached on first success and receive later changes.
 *
 * @module dsh-rewind/client/settings-probe
 */

/** A lazily resolved settings scope with change subscription. */
export interface SettingsProbe<T> {
  /** The resolved scope, re-probing while unavailable; undefined until it resolves. */
  scope(): T | undefined
  /**
   * Observe scope changes. Attaches to the host scope immediately when it is
   * resolved, otherwise on first successful probe. The returned unsubscribe
   * detaches the host subscription when the last listener leaves.
   */
  subscribe(listener: () => void): () => void
}

/**
 * Create a probe over a load that throws while the host is not ready.
 * @param load - returns the scope, or throws while unavailable.
 * @param attach - subscribes `notify` to a resolved scope; returns the host unsubscribe.
 */
export function createSettingsProbe<T>(
  load: () => T,
  attach: (scope: T, notify: () => void) => () => void,
): SettingsProbe<T> {
  let cached: T | undefined
  let detach: (() => void) | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const resolve = (): T | undefined => {
    if (cached === undefined) {
      try {
        cached = load()
      } catch {
        return undefined
      }
    }
    if (detach === undefined && listeners.size > 0) {
      detach = attach(cached, notify)
    }
    return cached
  }
  return {
    scope: resolve,
    subscribe(listener) {
      listeners.add(listener)
      resolve()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && detach !== undefined) {
          const release = detach
          detach = undefined
          release()
        }
      }
    },
  }
}
