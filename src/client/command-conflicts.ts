/**
 * Host ownership of the engine's command names.
 *
 * A client contribution may not share a name with a Host command. This state
 * starts optimistic (no Host owner) and is replaced only by a completed read of
 * the Session's Host catalog; a failed read keeps the previous snapshot and
 * schedules a backoff retry (until a read completes or `dispose()`), while a
 * superseded read is dropped.
 *
 * @module dsh-rewind/client/command-conflicts
 */
import { REWIND, UNDO, type RewindCommand } from './command-names.ts'

/** Read one Session's Host command names; undefined when unavailable. */
export type ReadHostCommands = (sessionId: string) => Promise<readonly string[] | undefined>

/** Latest known Host ownership of the engine's command names. */
export class CommandConflicts {
  private owns: Record<RewindCommand, boolean> = { [REWIND]: false, [UNDO]: false }
  private generation = 0
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  /** @param read - one Session's Host catalog read. */
  constructor(private readonly read: ReadHostCommands) {}

  /** Whether the name is free; optimistic until a read completes. */
  allows(name: RewindCommand): boolean {
    return !this.owns[name]
  }

  /**
   * Replace the snapshot with one Session's catalog.
   * A stale read leaves the previous snapshot in place; a failed read keeps
   * it and schedules a backoff retry so a transient outage cannot freeze the
   * probe at mount time.
   * @param sessionId - Session whose catalog applies.
   */
  async check(sessionId: string): Promise<void> {
    if (this.disposed) return
    const generation = ++this.generation
    const names = await this.read(sessionId).catch(() => undefined)
    if (this.disposed || generation !== this.generation) return
    if (names === undefined) {
      this.scheduleRetry(sessionId)
      return
    }
    this.clearTimer()
    this.failures = 0
    this.owns = { [REWIND]: names.includes(REWIND), [UNDO]: names.includes(UNDO) }
  }

  /** Stop retrying; a disposed probe never reads again. */
  dispose(): void {
    this.disposed = true
    this.clearTimer()
  }

  /** Schedule the next read with exponential backoff (1s doubling, 30s cap). */
  private scheduleRetry(sessionId: string): void {
    this.clearTimer()
    const delay = Math.min(1000 * 2 ** this.failures, 30_000)
    this.failures += 1
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.check(sessionId)
    }, delay)
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}
