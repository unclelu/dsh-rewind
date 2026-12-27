# Upstream Adoption Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Absorb the eleven worthwhile upstream changes (failure semantics, contract error surface, input guards, deterministic output, session-scope refill, dependency alignment, dead-code removal) into the fork's pure-TypeScript structure, in nine independently checkable logical changes.

**Architecture:** No structural changes. Task 1 makes the store's single swallow-point (`discardStorage`) fail-closed; Task 2 moves the store ensure ahead of the conversation marker write so the new failure source can never produce a half-applied rewind; Tasks 3–6 align behavior with contracts that already exist (`docs/contracts/store.md`, `engine-v1.md`); Task 7 moves the declared admission floor to the rc.1 line the repo already verifies against and adds drift guards; Tasks 8–9 remove audited dead code and sync two doc surfaces. Every task ends with `npm run check` green.

**Tech Stack:** TypeScript (NodeNext, `node:` imports), vitest, Node `fs/promises`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-27-upstream-adoption-design.md` (approved v2; §9 decisions are binding unless the user vetoes during review)

## Global Constraints

- **No `git commit` or `git push` without the user's explicit permission** (AGENTS.md) — every task ends with changes in the working tree and a `npm run check` pass; the §5 commit subjects are recorded per task and used only when the user says to commit. Commit steps are intentionally not executable steps in this plan.
- One logical change at a time: run the task's tests, then the full `npm run check`, before starting the next task.
- Code comments English; conventional-commit subjects (given per task) when committing.
- Error shape in the store stays plain `Error` (fork store contract); no `StoreResult` type, no new warning codes. `gc-failed` is retained for contract stability (spec §4.1) — do not delete it.
- `main` adapts only to the current DSH line (rc.1); raising the admission floor is the intended release.md behavior, not a regression (spec §4.6).
- Do not absorb (spec §8): upstream Rust scripts, upstream version numbers, the `gc-failed` deletion, the "version file writable" change (fork already equivalent).

## Review Focus

1. **Persistent (non-transient) discard failure** — if the first discard entry can never be deleted (permissions/read-only), every load re-fails: checkpoints stay unavailable while the conversation continues (the three host entry points warn and continue). This is the accepted exception in spec §4.1; Task 1 must test transient convergence only and must not claim persistent-failure convergence anywhere.
2. **Conversation-only commits must not gain a store dependency** — Task 2's ensure front-move applies only when the mode includes files. A pure `conversation` commit against a broken store must still succeed (existing behavior); a reasonable user hitting a corrupted store in conversation mode expects no new failure.
3. **Candidates picker compatibility** — changing candidates from HTTP-200 envelopes to real status codes (400/404/500) is safe only because the internal picker checks `response.ok` first (`src/client/host-api.ts:228`). If any consumer reads the old `rewind/*` codes or the 415 text body, it breaks silently; Task 5's selector cases plus the existing picker tests in `npm run check` are the net.
4. **`seq = MAX_SAFE_INTEGER` overflow** — `seq + 1` in `targetEventOf`'s read window must land as `target-missing`, never `internal` (spec §4.3, review M4). An off-by-one here turns a user error into an opaque 500.
5. **Admission floor vs. local verification** — after Task 7, a host older than rc.1 refuses to load the plugin by design. `npm run check` verifies against devDeps (already rc.1), so the suite stays green; the release note must say older hosts are refused (spec §4.6 cost statement).

---

### Task 1: discard fail-closed（`fix(store): discard 存储失败时 fail-closed`）

**Files:**
- Modify: `src/store/store.ts` (only `discardStorage`, lines 680–690)
- Test: `tests/checkpoint-store.test.ts` (extend; existing suite mocks/races are around lines 431–432)

**Interfaces:**
- Consumes: nothing.
- Produces: `discardStorage(sessionId: string, names: readonly string[]): Promise<void>` now **rejects on the first removal failure** (previously swallowed). All six call sites (`store.ts:596/606/612/623/628` with `DISCARD_NAMES`, `644` with `MANIFEST_DISCARD_NAMES`) inherit propagation with no call-site changes. `loadSession` rejects, `loaded` stays false, already-pushed warnings are lost (accepted, spec §4.1); the three host entry points (`agent/created`, `agent/pre-step`, `tools/execute`) keep warn-and-continue behavior unchanged.

- [ ] **Step 1: Write the failing tests**

In `tests/checkpoint-store.test.ts`, add a `vi.mock('node:fs/promises', …)` block that spreads the actual module and overrides `rm` to reject for one chosen path (the session's `META_FILE`) exactly once, then delegates. Cases:

1. Corrupt-meta discard fails once → first `loadSession` rejects, `store.isLoaded(sessionId)` is false; second `loadSession` succeeds (transient convergence from the leftover state).
2. Meta-missing branch (call site #1, `store.ts:596`) discard failure → `loadSession` rejects. (No existing case covers this branch.)
3. `parseMeta === null` branch (call site #3, `store.ts:612`) discard failure → `loadSession` rejects. (No existing case covers this branch.)

Do not use read-only-directory tricks (unreliable on Windows).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/checkpoint-store.test.ts`
Expected: the three new cases FAIL (load currently succeeds despite the removal failure).

- [ ] **Step 3: Implement the change in `discardStorage`**

Delete the empty `catch` (and rewrite the doc comment: failures now propagate so a half-deleted store can never be mistaken for a clean load; first failure aborts the loop). Keep the plain-`Error` shape; per spec §7 a wrapping message naming the entry is builder discretion — if added, keep it inside `discardStorage` only.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/checkpoint-store.test.ts`
Expected: PASS (including both new branch cases and the convergence case).

- [ ] **Step 5: Checkpoint**

Run: `npm run check`
Expected: all green. Leave in working tree; commit subject `fix(store): discard 存储失败时 fail-closed` only on user permission.

---

### Task 2: ensureStoreSession 前移到 marker 写入之前（`fix(engine): store ensure 前移到 marker 写入之前`）

**Files:**
- Modify: `src/engine.ts` (`commit()`, lines 318–391)
- Test: `tests/engine-contract.test.ts`

**Interfaces:**
- Consumes: Task 1's new fail-closed discard (the new failure source that makes the reorder necessary).
- Produces: in `commit()`, when the mode includes files, `ensureStoreSession(this.deps.store, session, this.log): Promise<void>` runs (a) in the `files`-only branch after `planOf` (line 347) and before the `turn-running` refusal/return, and (b) in the conversation/`both` branch after `planOf` (line 369) and **before** `dropPendingSteering` (line 371) and the marker `session.append` (line 372). The ensure inside `commitFiles` (line 428) stays as idempotent defense. Failure surfaces as `internal` before any write.

- [ ] **Step 1: Write the failing tests**

In `tests/engine-contract.test.ts`, inject a store whose `loadSession` throws (engine-level, not via the Task 1 fs mock):

1. `both` mode with failing load → result code `internal`, and the session log contains **no marker event** and no surface was replaced (assert on the fake session's log length/content before vs. after).
2. `files`-only mode with failing load → result code `internal`, `restoreAfter` was never called.
3. `conversation` mode with failing load → still succeeds (no store dependency added; Review Focus 2).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/engine-contract.test.ts`
Expected: case 1 FAILS today (marker is appended before the failing ensure inside `commitFiles`); case 2 FAILS (ensure happens, but after the turn-running check — the observable difference is the internal-vs-ordering; assert restore not called and code internal); case 3 passes already (guard against regression).

- [ ] **Step 3: Implement**

In `files` branch: after `const plan = planOf(...)` (line 347), add `await ensureStoreSession(this.deps.store, session, this.log)` before the `agent.status !== 'idle'` refusal. In the conversation/`both` branch: after `const plan = planOf(...)` (line 369) and the `messageId` line, add the same call guarded by `mode === 'both'`, before `dropPendingSteering(agent)`. Do not remove the ensure at line 428.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/engine-contract.test.ts`
Expected: PASS (all three cases).

- [ ] **Step 5: Checkpoint**

Run: `npm run check`
Expected: all green. Commit subject on permission: `fix(engine): store ensure 前移到 marker 写入之前`.

---

### Task 3: restoreAfter skipped/failed 按路径排序（`fix(store): restoreAfter skipped/failed 按路径排序`）

**Files:**
- Modify: `src/store/store.ts` (`restoreAfter`, lines 370–406; order before the return at line 405)
- Test: `tests/checkpoint-store.test.ts`

**Interfaces:**
- Consumes: `compareUtf8(a: string, b: string): number` from `src/store/fs.ts` (already used at `store.ts:1151–1153`); the contract in `docs/contracts/store.md:74–75` (UTF-8 byte order) — this task aligns implementation to the existing contract, no new semantics.
- Produces: `RestoreOutcome.skipped` and `RestoreOutcome.failed` sorted by `path` via `compareUtf8` at return time. `restored`/`deleted` are already ordered (they follow the sorted `plan.actions`) and stay untouched.

- [ ] **Step 1: Write the failing test**

Construct a restore where execution-time appends arrive out of order: e.g. two paths whose parent check fails (`skipped`, reason `parent`), visited in reverse alphabetical order (actions are sorted, so pick paths where the parent-mismatch appends happen in descending path order relative to the final list — simplest: force one apply failure (`failed`) and one parent skip whose paths interleave). Assert `skipped` and `failed` paths are in ascending `compareUtf8` order in the outcome. Do not duplicate the existing plan-level sort tests.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/checkpoint-store.test.ts`
Expected: FAIL (execution-appended entries are unsorted today).

- [ ] **Step 3: Implement**

Immediately before `return { restored, deleted, skipped, failed, noCheckpoint: false }` (line 405), add:

```ts
skipped.sort((a, b) => compareUtf8(a.path, b.path))
failed.sort((a, b) => compareUtf8(a.path, b.path))
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/checkpoint-store.test.ts`
Expected: PASS.

- [ ] **Step 5: Checkpoint**

Run: `npm run check`
Expected: all green. Commit subject on permission: `fix(store): restoreAfter skipped/failed 按路径排序`.

---

### Task 4: 非法 seq 报 target-missing（`fix(engine): 非法 seq 报 target-missing`）

**Files:**
- Modify: `src/engine.ts` (`targetEventOf`, lines 394–400)
- Test: `tests/engine-contract.test.ts`

**Interfaces:**
- Consumes: route layer already rejects non-integer `seq`/`headSeq` with `bad-request` (`Number.isSafeInteger`, `src/index.ts:453–454`); `EngineFailureError` codes per `docs/contracts/engine-v1.md` §4.
- Produces: guard predicate (spec §4.3, fixed): `!Number.isSafeInteger(seq) || seq < 0` → throws `EngineFailureError('target-missing', …)` **before** any `readEvents` call, i.e. in the resolve-target stage before reserve/head comparison (no side effects). `headSeq` gets no analogous guard (out-of-range integers already yield `head-changed`).

- [ ] **Step 1: Write the failing tests**

In `tests/engine-contract.test.ts`:

1. Commit with `seq = -1` → HTTP 404, code `target-missing` (route integer check passes negatives through to the engine).
2. Commit with `seq = Number.MAX_SAFE_INTEGER` → 404 `target-missing`, **not** `internal` (pins the `seq + 1` overflow behavior, Review Focus 4).
3. Preview with `seq = -1` → `target-missing` (not `internal`). Note `preview()` (engine.ts:289–308) does not call `targetEventOf`; if this case fails after Step 3, apply the same predicate at the start of `preview()`'s try block (builder discretion recorded in spec §7 — the predicate and code must stay identical).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/engine-contract.test.ts`
Expected: case 1 FAILS (today: `SessionLogOffset(-1)` path → `internal` or wrong code); case 2 behavior pinned either way.

- [ ] **Step 3: Implement**

First statement of `targetEventOf`:

```ts
if (!Number.isSafeInteger(seq) || seq < 0) {
  throw new EngineFailureError('target-missing', `no human user message at seq ${seq}`)
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/engine-contract.test.ts`
Expected: PASS; the existing `seq = 1.5` → 400 case (line 977) still passes unchanged.

- [ ] **Step 5: Checkpoint**

Run: `npm run check`
Expected: all green. Commit subject on permission: `fix(engine): 非法 seq 报 target-missing`.

---

### Task 5: 统一 candidates 错误面并脱敏 internal（`fix(host): 统一 candidates 错误面并脱敏 internal（含日志留痕）`）

**Files:**
- Modify: `src/engine.ts` (`failure()`, lines 454–459)
- Modify: `src/index.ts` (`createCandidatesHandler` lines 320–355; registration line 837)
- Test: `tests/engine-contract.test.ts` (candidates success case at 1020–1033; registry-fault internal case at 1058–1066)

**Interfaces:**
- Consumes: `readContractPayload(request)` (index.ts:389–406), `contractFailure(code, message)` (379–381), `CONTRACT_STATUS` (358–366), `RewindEngineDeps.log?(message: string): void` (engine.ts:120), `this.log` (engine.ts:449–451). The `guard` at index.ts:527–536 already logs-and-sanitizes adapter faults with the fixed text `'internal error'` — engine-originated `internal` must match that text.
- Produces:
  - `failure(error)`: `EngineFailureError` branch unchanged; unexpected-error branch logs the original via `this.log(...)` (message must contain the original error text) and returns `{ code: 'internal', message: 'internal error' }`.
  - `createCandidatesHandler(agentsOf, logError: (message: string) => void)`: body rewritten onto `readContractPayload` + `contractFailure`. Code mapping (spec §4.2): bad content-type / bad JSON / non-object / bad `sessionId` → `bad-request` (400); registry unavailable → log original context via `logError`, then `internal` (500, fixed text); session not attached → `session-not-found` (404, keep the informative message `session ${sessionId} is not attached`); catch-all → `logError` with original error, then `internal` fixed text. Success payload shape unchanged (`{ ok: true, value: { candidates } }`). Registration (line 837) passes `message => ctx.logger.error(message)`.
  - No change to `src/client/host-api.ts` (picker checks `response.ok` at line 228 first; the only observable change is the rejected-log text at 230–233, noted in the commit subject/body when committing).

- [ ] **Step 1: Write the failing tests**

In `tests/engine-contract.test.ts`:

1. Candidates selector cases (today only the success path at 1020–1033 exists): wrong content-type → 400 JSON `bad-request` (not 415 text); malformed JSON body → 400; empty `sessionId` → 400; registry unavailable → 500 `internal` with message exactly `'internal error'`; unattached session → 404 `session-not-found`; handler throw (e.g. `readEvents` rejecting) → 500 `internal`, body message exactly `'internal error'` and **not containing** the original error text, while the captured `ctx.logger.error` output **does** contain the original text.
2. Engine-origin internal: inject a store whose `preview` throws a distinctive error; commit/preview route returns `internal` with message `'internal error'`, and the engine log (via deps `log`) contains the original error text. (The existing case at 1058–1066 goes through registry fault → `guard` and cannot pin this; keep it and add a message assertion to it as a guard-strengthening.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/engine-contract.test.ts`
Expected: candidates cases FAIL (415/200-envelope/original-text leakage today); engine-origin case FAILS (original message returned today).

- [ ] **Step 3: Implement**

1. `failure()`: in the non-`EngineFailureError` branch, call `this.log(...)` with the original error rendered (`error instanceof Error ? error.message : String(error)`), prefixed consistently with other engine logs, then return `{ ok: false, code: 'internal', message: 'internal error' }`.
2. `createCandidatesHandler`: add the `logError` parameter; replace the local `failure()` helper and 415 branch with `readContractPayload`; map each branch per Interfaces above; both `internal` exits call `logError` before returning the fixed text. Keep the explanatory comment that this is the internal picker read over the full host surface.
3. Registration at line 837: `createCandidatesHandler(agentsOf, message => ctx.logger.error(message))`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/engine-contract.test.ts`
Expected: PASS (all selector cases, engine-origin case, existing success/internal cases).

- [ ] **Step 5: Checkpoint**

Run: `npm run check`
Expected: all green (picker tests included). Commit subject on permission: `fix(host): 统一 candidates 错误面并脱敏 internal（含日志留痕）`.

---

### Task 6: side 会话回填（`fix(client): side 会话回退后同样回填输入框`）

**Files:**
- Modify: `src/client/rewind-flow.ts` (`runRewindAndFill` signature/JSDoc lines 128–149; gate line 179)
- Modify: `src/client/index.ts` (call sites lines 489, 542; `isMainViewSession` definition 231–232 and its comment block from 220)
- Test: `tests/client-refill.test.ts` (helper line 94; cases 159–165)

**Interfaces:**
- Consumes: nothing.
- Produces: `runRewindAndFill(session, target, mode, setComposerText, restoreImages?, failureText?)` — the `isMainViewSession` parameter is gone; refill always targets the session the rewind happened in (composer resolution is already session-scoped, rewind-flow.ts:211–216). Do **not** add a "user switched away" guard (spec §4.5). Do **not** touch the unrelated mainView read at `client/index.ts:437`.

- [ ] **Step 1: Write the failing test**

Flip `tests/client-refill.test.ts:159–165`: the side-session case now asserts the composer **is** refilled after rewind. Update the helper at line 94 to the new signature (drop the `isMainViewSession` argument it passes).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/client-refill.test.ts`
Expected: FAIL (gate at rewind-flow.ts:179 still blocks refill).

- [ ] **Step 3: Implement**

1. `rewind-flow.ts`: delete the gate `if (!isMainViewSession(session.sessionId)) return` (line 179) and its preceding comment lines about session switching (177–178) — replace with a short comment stating refill is scoped to the origin session's composer by construction; delete the `isMainViewSession` parameter (line 145) and its `@param` JSDoc line (136).
2. `client/index.ts`: remove the argument at both call sites (489, 542); delete `isMainViewSession` (231–232) and its comment block (from 220). Leave line 437 untouched.
3. Fix any remaining references so `noUnusedParameters` (tsconfig.base.json:10–11) is satisfied.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/client-refill.test.ts`
Expected: PASS.

- [ ] **Step 5: Checkpoint**

Run: `npm run check`
Expected: all green (typecheck catches leftover parameter references). Commit subject on permission: `fix(client): side 会话回退后同样回填输入框`.

---

### Task 7: 依赖声明对齐 rc.1 并加守卫（`chore(deps): 声明与 rc.1 适配线对齐并加守卫`）

**Files:**
- Modify: `package.json` (engines line 25; peers lines ~77–201 incl. sandbox at 89, cordis at 78, schemastery at 94; devDeps incl. `dsh-client-store` at 158) and `package-lock.json` (via npm)
- Test: `tests/package-layout.test.ts` (tuple test 144–162; cordis/schemastery test 164–183)

**Interfaces:**
- Consumes: `docs/release/release.md:72–86` rules (engines.dsh is the admission criterion; peers mirror the same range; devDeps + `npm run check` are the verification record). devDeps already point at rc.1 — no installs of new versions needed.
- Produces:
  - `engines.dsh` = `>=0.4.0-rc.1 <0.5.0-0`; every remaining `@deepseek-ai/dsh-*` peer carries the same floor (keep each entry's existing range form, replacing the alpha floor with `0.4.0-rc.1`).
  - `@deepseek-ai/cordis` peer → `^4.3.0`; `@deepseek-ai/schemastery` peer → `^3.21.0` (declaration hygiene to the verified dev line; make no claim of consuming specific new APIs).
  - Deleted entirely (peer + peerDependenciesMeta + devDep where present): `@deepseek-ai/dsh-sandbox`.
  - Deleted devDeps (zero references, audit-verified): `@deepseek-ai/dsh-client-store`, `@deepseek-ai/dsh-client-ui-input-trigger`, `@deepseek-ai/dsh-command-compact`, `@deepseek-ai/dsh-compaction-basic`, `@deepseek-ai/dsh-plan-mode`, `@deepseek-ai/dsh-user-questions`.
  - Final peer declaration set: **14 `dsh-*` + cordis + schemastery = 16 entries**, frozen by an explicit list assertion in the test.
  - `package-layout.test.ts` guards extended: (a) prerelease-aware tuple comparison — engines floor, `dsh-*` peer floors, and `dsh-*` devDep lines must agree including prerelease tag (the current regex at line 152 ignores prerelease, which is exactly how the drift passed); (b) explicit peer-floor string assertions for cordis `^4.3.0` and schemastery `^3.21.0`; (c) exact-version pin assertion extended to all `dsh-*` devDeps (today only cordis/schemastery at line 175); (d) explicit 16-entry peer manifest assertion. The guard freezes the **declaration set only** — imports without peers (e.g. `dsh-agent` imported at engine.ts:15) are intentional and out of scope.

- [ ] **Step 1: Verify zero references for the seven deletions**

Grep each of the seven package names across `src/`, `scripts/`, `tests/` (excluding `package.json`/`package-lock.json`).
Expected: no hits (audit already confirmed; re-verify because deletion is destructive). If any hit appears, stop and report instead of deleting that package.

- [ ] **Step 2: Extend the guard first; run it red against the current manifest**

Edit `tests/package-layout.test.ts` per Produces (a)–(d).
Run: `npx vitest run tests/package-layout.test.ts`
Expected: FAIL against the current (alpha-floor) manifest — this red run is the drift-regression evidence required by spec §6.

- [ ] **Step 3: Align `package.json`**

Apply every change listed in Produces. Then sync the lockfile: `npm install` (removals only; no version bumps).
Run: `npx vitest run tests/package-layout.test.ts`
Expected: PASS.

- [ ] **Step 4: Full check**

Run: `npm run check`
Expected: all green (build must not depend on any deleted devDep; if the build referenced one, that package's Step 1 grep missed a dynamic/`peerDependenciesMeta`-only usage — restore that one package and report).

- [ ] **Step 5: Checkpoint**

Leave in working tree (including lockfile). Commit subject on permission: `chore(deps): 声明与 rc.1 适配线对齐并加守卫`.

---

### Task 8: 死代码清理六项（`refactor: 删除未用代码与死导出`）

**Files:**
- Modify: `src/client/host-api.ts` (18–25), `src/client/index.ts` (119), `src/engine.ts` (323, 358, 363–365; `waitForAgentIdle` 193–~215), `src/rewind.ts` (24), `src/client/popover.ts` (53, 184, 375–376, 425, 438–441), `src/client/pending-mount.tsx` (180–181), `scripts/session-decode.mjs` (77, 85)
- Test: `tests/engine-contract.test.ts` (abort case 955–960 to delete/rewrite; timeout case from 945 kept); existing popover/client suites

**Interfaces:**
- Consumes: spec §4.7's per-item zero-reference evidence. Produces six independent deletions, each revertible on its own (spec §4.7):
  1. `host-api.ts`: delete the exported `ContractErrorCode` type (18–25). The host-side same-named local type in `src/index.ts` (369–376) is independent and stays.
  2. `client/index.ts`: delete `ClientContext.commandUi` field (119); keep the `inject` at line 77 (real access path is `ctx.get('commandUi')`, line 395).
  3. `engine.ts`: delete `CommitInput.signal` (323), the aborted branches (358 signal pass-through removed with the parameter; 363–365 aborted check), and `waitForAgentIdle`'s `signal` parameter with its abort-listener internals. Rationale to record in the commit body (spec §4.7.3): wiring would cost one parameter at `index.ts:504`, but the wait already caps at 5s, cancel is irreversible once sent, a disconnected client has no receiver, and `Request.signal` semantics on the agent-registry side are unverified — deliberate tradeoff, not a cost decision.
  4. `rewind.ts`: remove the `'no-user-messages'` member (line 24) from the error-code union (no throw site, no match site).
  5. Popover: remove the unread fields of the `retract` object (popover.ts:53) and `DurablePopoverOptions.anchor` (184). Construction points `durableOpts` assembly (438–441) and the pending-mount closure (pending-mount.tsx:180–181, which calls `retractPending` directly) must be updated together; the pending-variant discriminant (existence checks at popover.ts:425 and `openRetractPopover` 375–376) becomes a boolean or stays an empty object — builder's choice, pinned by the popover tests. `PopoverOptions.anchor` (36) is a different, live field — do not touch it.
  6. `scripts/session-decode.mjs`: `decodeBuffer` becomes private (drop export, line 77); `decodeFile` (85) loses its export but keeps internal/CLI use.

- [ ] **Step 1: Re-verify zero references per item**

Grep each symbol (`ContractErrorCode` in client, `commandUi` field reads, `signal` in engine tests, `'no-user-messages'`, `DurablePopoverOptions` anchor reads, `decodeBuffer`/`decodeFile` imports outside the script).
Expected: no production consumers for each (audit evidence in spec §4.7). Any unexpected consumer stops that sub-item — report, don't delete.

- [ ] **Step 2: Update tests first**

Delete or rewrite the `waitForAgentIdle` abort direct test (`engine-contract.test.ts:955–960`); keep the timeout case (from 945). Run: `npx vitest run tests/engine-contract.test.ts` — expected: abort case removed, rest green except known popover-affected cases not yet updated.

- [ ] **Step 3: Apply the six deletions**

Edit the files listed above, item by item. After item 3, `waitForAgentIdle(agent, timeoutMs?)` signature is `(agent: Agent, timeoutMs?: number)` with internal `Promise.race([agent.whenIdle(), timeout])` only; the `index.ts:504` commit call site is unchanged (it never passed a signal).

- [ ] **Step 4: Run affected suites**

Run: `npx vitest run tests/engine-contract.test.ts tests/client-refill.test.ts` plus the popover suite(s) under `tests/`.
Expected: PASS.

- [ ] **Step 5: Checkpoint**

Run: `npm run check`
Expected: all green (`noUnusedLocals` typecheck is the backstop for missed references). Commit subject on permission: `refactor: 删除未用代码与死导出`.

---

### Task 9: 文档同步（`docs: 同步 React 注释与 tracking-boundary 中文限制`）

**Files:**
- Modify: `scripts/build.mjs` (comments at lines 16, 84–85)
- Modify: `docs/tracking-boundary.zh.md` (locate exact path via glob `**/tracking-boundary*`)

**Interfaces:**
- Consumes: the adapted DSH's installed web profile (`PLATFORM_MODULES`) from the local DSH installation; upstream `a234dff` English additions to the tracking-boundary doc (read the upstream English text — do not overwrite the fork's Chinese wording wholesale).
- Produces: build comments state the verified external-React source, or stay versionless if unverifiable (below); Chinese tracking-boundary gains the English version's new restrictions item-by-item.

- [ ] **Step 1: Verify the external React version before writing any number**

Search the installed DSH checkout (per the session runtime context, or wherever `dsh` resolves) for `PLATFORM_MODULES` and the React entry.
Expected outcomes (exactly one):
  - Found with a version → comment cites that version **and its source** (e.g. "host web profile PLATFORM_MODULES (dsh 0.4.0-rc.1)").
  - Not found / ambiguous → comment says only that React is external and resolved by the harness web profile, with **no version number**. Never copy the upstream comment's number (review M10): the repo's own devDeps React 19 is the build toolchain's version, not proof of the host-resolved one.

- [ ] **Step 2: Rewrite the three comments in `scripts/build.mjs`**

Lines 16 and 84–85: replace "React 18" claims with the Step 1 outcome. Comments stay English (repo rule).

- [ ] **Step 3: Sync `tracking-boundary.zh.md`**

Diff the upstream English additions (`a234dff`) against the current Chinese text; add each new restriction in matching Chinese wording, preserving existing local phrasing elsewhere. Do not replace the whole file.

- [ ] **Step 4: Checkpoint**

Run: `npm run check`
Expected: all green (docs-only, but the gate also re-verifies nothing else drifted). Commit subject on permission: `docs: 同步 React 注释与 tracking-boundary 中文限制`.

---

## Self-Review

**Spec coverage:** §4.1 → Tasks 1–2; §4.2 → Task 5; §4.3 → Task 4; §4.4 → Task 3; §4.5 → Task 6; §4.6 → Task 7; §4.7 → Task 8; §4.8 → Task 9. §6 verification items map to Task 1 (discard/convergence/branches), Task 2 (both-mode no-half-success), Task 3 (ordering), Task 4 (seq -1/MAX), Task 5 (candidates selector set + engine-origin dual assertion), Task 6 (side refill flip), Task 7 (guard red-then-green). §8 non-adoptions are in Global Constraints. §9 decisions: #1 discard → Task 1; #2 error surface → Task 5; #3 ordering → Task 3; #4 sandbox full deletion → Task 7; #5 signal deletion → Task 8 item 3; #6 (dead-code batching) → Task 8 ordering after Task 5; #7 ensure front-move → Task 2. No spec section lacks a task.

**Step scan:** Every step names an exact file, signature, command, or assertion; test steps carry concrete inputs and expected codes/statuses from the spec. Two deliberate builder-discretion points are bounded: Task 1's optional error wrapping (inside `discardStorage` only) and Task 8 item 5's discriminant representation (boolean vs. empty object, pinned by existing popover tests). Task 9 Step 1 is a verification step with exactly two enumerated outcomes, not an open question.

**Type consistency:** `discardStorage` signature unchanged (Task 1); `ensureStoreSession(store, session, log)` reused verbatim (Task 2); `compareUtf8` from `fs.ts` (Task 3); guard predicate identical in both possible sites (Task 4); `createCandidatesHandler(agentsOf, logError)` defined in Task 5 Interfaces and used at registration; `runRewindAndFill` new parameter list stated once (Task 6); peer count "16" consistent across Task 7 Produces and guard (d); `waitForAgentIdle(agent, timeoutMs?)` new signature stated in Task 8 Step 3.

**Review Focus coverage:** Focus 1 → Task 1 Step 1 (transient-only cases; no persistent-convergence claim). Focus 2 → Task 2 Step 1 case 3. Focus 3 → Task 5 Step 1 selector cases + full check. Focus 4 → Task 4 Step 1 case 2. Focus 5 → Task 7 (floor raise by design; check green against rc.1 devDeps) recorded here and in Global Constraints.

**Proportion:** The plan is longer than the spec's §4–§6 because nine independently gated tasks each need files, interfaces, and fail-first steps; bodies are nonetheless signatures/assertions, with code blocks only where the spec fixes exact text (Task 3 sort lines, Task 4 predicate, Task 5 fixed message). No task transcribes an implementation.
