/**
 * Host-internal rewind engine: the one pair of operations the command front
 * doors and the public v1 contract share. Inputs are plain data; results carry
 * stable codes and raw outcomes, never localized copy. Request validation,
 * HTTP/command framing and user-facing text belong to the adapters.
 *
 * The two effects are orthogonal: `conversation` cuts the model-visible surface
 * by appending one marker, `files` reconciles the target checkpoint against the
 * live disk. Neither operation keeps server-side plan state: the only binding
 * between preview and commit is the caller-supplied `headSeq`.
 *
 * @module dsh-rewind/engine
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import { REWIND_MARKER_CONTENT, REWIND_MARKER_SOURCE } from './marker.ts'
import { isHumanUserMessageEvent, planRewind, RewindError, type RewindPlan } from './rewind.ts'
import {
  SnapshotStore,
  isStoreRefusedError,
  isUnknownStoreVersionError,
  type FailedCode,
  type RestoreOutcome,
  type SkippedPath,
  type StoreSession,
} from './store/index.ts'
import { formatStoreWarning } from './store-warnings.ts'

/** The contract's major version, reported by `GET /v1/health`. */
export const CONTRACT_VERSION = 2

/** Which of the two effects a commit executes. */
export type RewindMode = 'conversation' | 'files' | 'both'

/** Why the file effect cannot run for the target. */
export type AvailabilityReason = 'no-checkpoint' | 'store-unsupported' | 'store-unavailable'

/** Contract vocabulary for a path the file effect leaves alone. */
export type ContractSkipReason = 'oversized' | 'parent-changed' | 'unsafe' | 'missing'

/** Contract vocabulary for an expected failure. */
export type EngineErrorCode =
  | 'target-missing'
  | 'not-on-surface'
  | 'head-changed'
  | 'turn-running'
  | 'commit-in-flight'
  | 'internal'

/** One path the file effect leaves alone. */
export interface ContractSkipped {
  readonly path: string
  readonly reason: ContractSkipReason
}

/** One failed file write, with a stable code and sanitized message. */
export interface ContractFailed {
  readonly path: string
  readonly code: FailedCode
  readonly message: string
}

/** The content a rewind withdraws, for the caller to refill or resend. */
export interface Withdraw {
  /** Joined text blocks of the target user message. */
  readonly text: string
  /** The target's non-text content blocks, passed through unchanged. */
  readonly attachments: readonly ContentBlock[]
}

/** File effect preview: either the diff list or why it cannot run. */
export type FilesPreview =
  | {
    readonly available: true
    /** Disk changes the commit would apply, sorted by path. */
    readonly changes: readonly { readonly path: string; readonly action: 'restore' | 'delete' }[]
    readonly skipped: readonly ContractSkipped[]
    readonly failed: readonly ContractFailed[]
  }
  | { readonly available: false; readonly reason: AvailabilityReason }

/** Result of `preview`: the session head plus the two effect descriptions. */
export interface PreviewValue {
  readonly headSeq: number
  readonly withdraw: Withdraw
  readonly files: FilesPreview
}

/** File effect result: either the applied diff or why it did not run. */
export type FilesCommit =
  | {
    readonly applied: true
    readonly restored: readonly string[]
    readonly deleted: readonly string[]
    readonly skipped: readonly ContractSkipped[]
    readonly failed: readonly ContractFailed[]
  }
  | { readonly applied: false; readonly reason: AvailabilityReason }

/** How a commit settled: fully, with file failures left behind, or not at all. */
export type CommitOutcome = 'committed' | 'partial' | 'not-committed'

/** Result of `commit`: only the requested effects are present. */
export interface CommitValue {
  readonly conversation?: { readonly rewound: true }
  readonly files?: FilesCommit
  readonly outcome: CommitOutcome
}

/** Outcome of a files-only commit, whose segment has no marker to land. */
function filesOutcome(files: FilesCommit): CommitOutcome {
  if (!files.applied) return 'not-committed'
  return files.failed.length > 0 ? 'partial' : 'committed'
}

/** Outcome of a `both` commit whose marker landed: any file shortfall is `partial`. */
function bothOutcome(files: FilesCommit): CommitOutcome {
  return !files.applied || files.failed.length > 0 ? 'partial' : 'committed'
}

/** One expected engine failure. Unexpected throws become `internal`. */
export interface EngineFailure {
  readonly ok: false
  readonly code: EngineErrorCode
  /** Diagnostic detail (not stable copy). */
  readonly message: string
}

/** Either a successful value or a stable failure code. */
export type EngineResult<T> = { readonly ok: true; readonly value: T } | EngineFailure

/** Everything one mounted engine needs from the host. */
export interface RewindEngineDeps {
  readonly store: SnapshotStore
  /** Store warnings and diagnostics; defaults to silently dropping them. */
  log?(message: string): void
}

/** Read the committed log as one immutable snapshot: the stable asynchronous full-range read. */
function readLog(session: Session): Promise<readonly SessionEvent[]> {
  return session.readEvents()
}

/**
 * The event at one log position; `seq` indexes the log directly (the
 * `seq = log.length` contiguity contract), so `events` must be the full
 * snapshot from seq 0.
 */
function eventAtOf(events: readonly SessionEvent[], seq: number): SessionEvent | undefined {
  const event = events[seq]
  return event?.seq === seq ? event : undefined
}

/** The target's `user/message` id, or undefined when the event is not one. */
export function targetMessageIdOf(events: readonly SessionEvent[], targetSeq: number): string | undefined {
  const event = eventAtOf(events, targetSeq)
  return event?.type === 'user/message' ? event.data.id : undefined
}

/**
 * The target's seq for one durable `user/message` id, or undefined. The
 * official user-action slot addresses a message by identity, so this is the
 * only lookup the v1 routes need for it.
 */
export function seqOfUserMessage(events: readonly SessionEvent[], messageId: string): number | undefined {
  // Clicks target recent messages far more often than old ones.
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (isHumanUserMessageEvent(event) && event.data.id === messageId) return event.seq
  }
  return undefined
}

/** Build the host-independent session facts the store loader needs. */
export async function storeSessionOf(session: Session): Promise<StoreSession> {
  const messageIds: string[] = []
  for (const event of await readLog(session)) {
    if (event.type === 'user/message') messageIds.push(event.data.id)
  }
  return { id: session.id, version: session.header.version, messageIds }
}

/** Load a session's checkpoint store once, logging its one-time warnings. */
export async function ensureStoreSession(
  store: SnapshotStore,
  session: Session,
  log: (message: string) => void,
): Promise<void> {
  if (store.isLoaded(session.id) && store.isLoadedReadOnly(session.id) !== true) return
  // The message ids are a pre-load snapshot by design: the store refuses every
  // checkpoint write until this load completes (`assertUsable`), so a message
  // appended in the meantime cannot own one. The id prune drops only orphans.
  const { warnings } = await store.loadSession(await storeSessionOf(session))
  for (const warning of warnings) log(`[dsh-rewind] ${formatStoreWarning(warning)}`)
}

/**
 * Load through the zero-write variant for preview paths: describing a rewind
 * must never discard, rewrite or garbage-collect the store. A later writable
 * ensure reloads the state before writing.
 */
export async function ensureStoreSessionReadOnly(
  store: SnapshotStore,
  session: Session,
  log: (message: string) => void,
): Promise<void> {
  if (store.isLoaded(session.id)) return
  const { warnings } = await store.loadSession(await storeSessionOf(session), { readOnly: true })
  for (const warning of warnings) log(`[dsh-rewind] ${formatStoreWarning(warning)}`)
}

/**
 * How long a cancelled turn gets to quiesce. Deliberately below the client's
 * 8s request timeout: the client must receive the `turn-running` result (or
 * the finished commit) before its own transport deadline.
 */
const QUIESCE_TIMEOUT_MS = 5_000

/**
 * Wait until an agent reaches idle (a running turn stops), or the deadline
 * hits. Uses the agent's own `whenIdle()` — the loop's activity promise — so a
 * `maintenance` phase, which reads `idle` in `status`, is still followed.
 */
export async function waitForAgentIdle(agent: Agent, timeoutMs = QUIESCE_TIMEOUT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      agent.whenIdle(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('rewind idle wait timed out')), timeoutMs)
      }),
    ])
    return true
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Drop every pending steering (next-step) inbox message. */
function dropPendingSteering(agent: Agent): void {
  for (const message of [...agent.inbox.nextStep]) {
    agent.inbox.remove(message.id)
  }
}

/**
 * Build the rewind marker: a `user/message` carrying the surface-replace op over
 * the target and every surface node after it. `user/message` is the only surface
 * type that can cite the shadowed seqs via `sourceEventSeqs`; the marker is
 * appended while idle, outside any turn (see `docs/architecture.md`).
 */
function buildMarker(): UserMessage {
  return createUserMessage({ content: REWIND_MARKER_CONTENT, source: REWIND_MARKER_SOURCE })
}

/** Map the store's internal skip vocabulary to the contract's. */
function contractSkip(skip: SkippedPath): ContractSkipped {
  return {
    path: skip.path,
    reason: skip.reason === 'parent' ? 'parent-changed' : skip.reason,
  }
}

/** Thrown inside the engine for an expected failure; converted at the boundary. */
class EngineFailureError extends Error {
  constructor(readonly code: EngineErrorCode, message: string) {
    super(message)
    this.name = 'EngineFailureError'
  }
}

/** Read the target message's withdrawable content (text plus non-text blocks). */
function withdrawOf(events: readonly SessionEvent[], targetSeq: number): Withdraw {
  const event = eventAtOf(events, targetSeq)
  if (event?.type !== 'user/message') {
    throw new EngineFailureError('target-missing', `no user message at seq ${targetSeq}`)
  }
  const content = event.data.content
  return {
    text: content.map(block => block.type === 'text' ? block.text : '').join(''),
    attachments: content.filter(block => block.type !== 'text'),
  }
}

/** Resolve one seq into a validated plan over the same log snapshot, or `target-missing`. */
function planOf(events: readonly SessionEvent[], session: Session, seq: number): RewindPlan {
  try {
    return planRewind(events, session.surface.nodes, seq)
  } catch (error) {
    if (error instanceof RewindError) {
      throw new EngineFailureError(error.code === 'not-on-surface' ? 'not-on-surface' : 'target-missing', error.message)
    }
    throw error
  }
}

/**
 * Whether `event` is a landed rewind marker already covering `seq`: the
 * retry-reconciliation key (the append cites every shadowed seq).
 */
function coversRewindTarget(event: SessionEvent, seq: number): boolean {
  if (event.type !== 'user/message') return false
  const source = (event.data as { readonly source?: { readonly kind?: unknown } }).source
  if (source?.kind !== REWIND_MARKER_SOURCE.kind) return false
  const seqs = (event as { readonly sourceEventSeqs?: unknown }).sourceEventSeqs
  return Array.isArray(seqs) && seqs.includes(seq)
}

/** The mount's rewind engine: per-session commit exclusion plus the two operations. */
export class RewindEngine {
  /** Sessions with a commit currently executing. */
  private readonly inflight = new Set<string>()

  constructor(private readonly deps: RewindEngineDeps) {}

  /** Whether a commit owns this session right now (the checkpoint pipeline skips then). */
  isCommitting(sessionId: string): boolean {
    return this.inflight.has(sessionId)
  }

  /**
   * Describe what a commit would do. Read-only and repeatable: it never appends,
   * restores, cancels or mutates checkpoint state.
   */
  async preview(input: {
    readonly session: Session
    readonly seq: number
  }): Promise<EngineResult<PreviewValue>> {
    // Bind the reported head to the snapshot entering preview, before any
    // await can move it: the plan and the head then describe one instant.
    const headSeq = input.session.seq - 1
    try {
      const events = await readLog(input.session)
      const plan = planOf(events, input.session, input.seq)
      let files: FilesPreview
      try {
        files = await this.previewFiles(input.session, targetMessageIdOf(events, plan.targetSeq))
      } catch (error) {
        // Segment isolation: a file-store fault degrades only the file
        // segment; the conversation withdrawal comes from the log alone.
        this.log(`[dsh-rewind] file preview failed: ${error instanceof Error ? error.message : String(error)}`)
        files = { available: false, reason: 'store-unavailable' }
      }
      return {
        ok: true,
        value: {
          headSeq,
          withdraw: withdrawOf(events, plan.targetSeq),
          files,
        },
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /**
   * Execute the requested effects after binding to the caller's session head.
   * The order is fixed: validate the target, reserve the session, compare the
   * head (no cancellation yet), then, for a conversation effect, cancel and
   * await quiescence BEFORE planning the surface. A mismatch causes neither a
   * write nor a cancellation; planning after the wait lets the marker cover
   * surface events an in-flight tool appends during cancellation.
   * In `both` mode the file effect lands before the marker append (the commit
   * point), so a file-phase failure is `not-committed` with the surface
   * untouched, and a retried commit whose marker already landed reconciles
   * instead of failing `head-changed`.
   */
  async commit(input: {
    readonly agent: Agent
    readonly seq: number
    readonly headSeq: number
    readonly mode: RewindMode
  }): Promise<EngineResult<CommitValue>> {
    const { agent, mode } = input
    const session = agent.session
    const sessionId = session.id
    try {
      // Resolve the target event before reserving the session; surface eligibility
      // is checked after the head so a replayed conversation commit reports the
      // stale binding (I2) rather than a generic missing target.
      await this.targetEventOf(session, input.seq)
      if (this.inflight.has(sessionId)) {
        throw new EngineFailureError('commit-in-flight', `a rewind is already running for session ${sessionId}`)
      }
      this.inflight.add(sessionId)
      try {
        const head = session.seq - 1
        if (head !== input.headSeq) {
          // Idempotent retry: a commit whose marker already landed (e.g. the
          // client timed out after the commit point) reconciles to its prior
          // outcome instead of dead-ending. Files-only commits append no
          // marker, so they keep the plain refusal.
          if (mode !== 'files') {
            const reconciled = await this.priorCommitOutcome(session, input.seq, mode)
            if (reconciled !== undefined) return reconciled
          }
          throw new EngineFailureError('head-changed', `session head is ${head}, expected ${input.headSeq}`)
        }
        if (mode === 'files') {
          // A file-only restore must not kill the turn holding the workspace;
          // surface eligibility is checked before the running-turn refusal, as
          // before.
          const events = await readLog(session)
          const plan = planOf(events, session, input.seq)
          // Ensure before the refusal so a store failure surfaces as `internal`
          // ahead of any effect; the ensure inside `commitFiles` stays as the
          // idempotent backstop.
          await ensureStoreSession(this.deps.store, session, this.log)
          if (agent.status !== 'idle') {
            throw new EngineFailureError('turn-running', 'the turn is still running')
          }
          const files = await this.commitFiles(session, targetMessageIdOf(events, plan.targetSeq))
          return { ok: true, value: { files, outcome: filesOutcome(files) } }
        }
        // In `both` mode the store ensure must succeed before the running
        // turn is cancelled (irreversible) or any write happens, so a store
        // failure surfaces as `internal` ahead of any effect — never a
        // cancelled turn with no rewind behind it. Conversation-only commits
        // intentionally keep no store dependency.
        if (mode === 'both') await ensureStoreSession(this.deps.store, session, this.log)
        if (agent.status !== 'idle') {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
          const stopped = await waitForAgentIdle(agent)
          if (!stopped) {
            throw new EngineFailureError('turn-running', 'the running turn did not stop in time')
          }
        }
        // Plan after quiescence: a tool result appended while the turn stopped
        // belongs to the withdrawn surface and must be inside the marker range.
        const events = await readLog(session)
        const plan = planOf(events, session, input.seq)
        const messageId = targetMessageIdOf(events, plan.targetSeq)
        dropPendingSteering(agent)
        // `both` lands the file effect FIRST: the marker append below is the
        // commit point, so a file-phase failure reports `not-committed` with
        // the conversation surface untouched (retryable) instead of a landed
        // marker surfacing as `internal`.
        let files: FilesCommit | undefined
        if (mode === 'both') {
          try {
            files = await this.commitFiles(session, messageId)
          } catch (error) {
            this.log(`[dsh-rewind] both-mode file phase failed before the marker; commit not landed: ${error instanceof Error ? error.message : String(error)}`)
            return { ok: true, value: { outcome: 'not-committed' } }
          }
        }
        session.append('user/message', buildMarker(), {
          surfaceOp: {
            op: 'replace',
            startSeq: plan.surfaceStart as SessionSeq,
            endSeq: plan.surfaceEnd as SessionSeq,
          },
          sourceEventSeqs: [...plan.shadowedSeqs] as SessionSeq[],
        })
        const value: CommitValue = {
          conversation: { rewound: true as const },
          ...(files !== undefined ? { files } : {}),
          outcome: files !== undefined ? bothOutcome(files) : 'committed',
        }
        return { ok: true, value }
      } finally {
        this.inflight.delete(sessionId)
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /**
   * Reconcile a retried conversation/both commit whose marker already
   * landed: the file effect re-runs idempotently and the marker is never
   * appended twice. Undefined when no landed marker covers the target.
   */
  private async priorCommitOutcome(
    session: Session,
    seq: number,
    mode: RewindMode,
  ): Promise<EngineResult<CommitValue> | undefined> {
    const events = await readLog(session)
    if (!events.some(event => coversRewindTarget(event, seq))) return undefined
    if (mode === 'conversation') {
      return { ok: true, value: { conversation: { rewound: true }, outcome: 'committed' } }
    }
    let files: FilesCommit | undefined
    try {
      files = await this.commitFiles(session, targetMessageIdOf(events, seq))
    } catch (error) {
      // The marker already landed, so a file-phase throw cannot un-land it:
      // the replay settles `partial` (conversation effective, files failed).
      this.log(`[dsh-rewind] replay file phase failed after the marker: ${error instanceof Error ? error.message : String(error)}`)
    }
    return {
      ok: true,
      value: {
        conversation: { rewound: true },
        ...(files !== undefined ? { files } : {}),
        outcome: files !== undefined ? bothOutcome(files) : 'partial',
      },
    }
  }

  /** Resolve one seq to its human user message, or `target-missing`. */
  private async targetEventOf(session: Session, seq: number): Promise<void> {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= Number.MAX_SAFE_INTEGER) {
      // The last clause keeps `seq + 1` below inside the safe-integer range
      // `SessionLogOffset` accepts; at the boundary the window itself is illegal.
      throw new EngineFailureError('target-missing', `no human user message at seq ${seq}`)
    }
    // A one-event window: the pre-reservation check never needs the whole log.
    const [event] = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
    if (event === undefined || !isHumanUserMessageEvent(event)) {
      throw new EngineFailureError('target-missing', `no human user message at seq ${seq}`)
    }
  }

  /** Describe the file effect for one target, including why it cannot run. */
  private async previewFiles(session: Session, messageId: string | undefined): Promise<FilesPreview> {
    if (messageId === undefined) return { available: false, reason: 'no-checkpoint' }
    await ensureStoreSessionReadOnly(this.deps.store, session, this.log)
    try {
      const preview = await this.deps.store.preview(session.id, messageId)
      // A missing checkpoint is a per-target fact: never derive the reason from
      // the live recording setting, which says nothing about when it ran.
      if (preview.noCheckpoint) return { available: false, reason: 'no-checkpoint' }
      return {
        available: true,
        changes: preview.files,
        skipped: preview.skipped.map(contractSkip),
        failed: preview.failed,
      }
    } catch (error) {
      if (isUnknownStoreVersionError(error)) {
        this.log(`[dsh-rewind] checkpoint store v${error.version} is newer than this plugin understands; file preview skipped`)
        return { available: false, reason: 'store-unsupported' }
      }
      if (isStoreRefusedError(error)) {
        this.log('[dsh-rewind] checkpoint store root refused; file preview skipped')
        return { available: false, reason: 'store-unavailable' }
      }
      throw error
    }
  }

  /** Apply the file effect for one target, or report why it did not run. */
  private async commitFiles(session: Session, messageId: string | undefined): Promise<FilesCommit> {
    if (messageId === undefined) return { applied: false, reason: 'no-checkpoint' }
    await ensureStoreSession(this.deps.store, session, this.log)
    let outcome: RestoreOutcome
    try {
      outcome = await this.deps.store.restoreAfter(session.id, messageId)
    } catch (error) {
      if (isUnknownStoreVersionError(error)) {
        this.log(`[dsh-rewind] checkpoint store v${error.version} is newer than this plugin understands; file restore skipped`)
        return { applied: false, reason: 'store-unsupported' }
      }
      if (isStoreRefusedError(error)) {
        this.log('[dsh-rewind] checkpoint store root refused; file restore skipped')
        return { applied: false, reason: 'store-unavailable' }
      }
      throw error
    }
    if (outcome.noCheckpoint) return { applied: false, reason: 'no-checkpoint' }
    return {
      applied: true,
      restored: outcome.restored,
      deleted: outcome.deleted,
      skipped: outcome.skipped.map(contractSkip),
      failed: outcome.failed,
    }
  }

  private log = (message: string): void => {
    this.deps.log?.(message)
  }

  /** Convert an expected failure or an unexpected throw into a result. */
  private failure<T>(error: unknown): EngineResult<T> {
    if (error instanceof EngineFailureError) {
      return { ok: false, code: error.code, message: error.message }
    }
    // Unexpected faults keep their original text in the log only; the contract
    // surface carries the fixed `internal error` text, matching the route guard.
    this.log(`[dsh-rewind] internal failure: ${error instanceof Error ? error.message : String(error)}`)
    return { ok: false, code: 'internal', message: 'internal error' }
  }
}
