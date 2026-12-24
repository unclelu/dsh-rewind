# Pure-TS Checkpoint Store Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Rust checkpoint store (`native/store/`, 2438 lines) with a pure-TypeScript content-addressed v4 store behind the unchanged `SnapshotStore` facade, and delete the whole native build chain.

**Architecture:** Three new modules under `src/store/` — manifest codec (`manifest.ts`), fs primitives (`fs.ts`), and the store engine (`store.ts` holding `SnapshotStore`) — replacing `rust.ts`. Disk layout v4: per-session `meta.json` + single `manifest.json` + `blobs/<aa>/<sha256>` + `staging/<token>`. All host-visible signatures stay identical to `rust.ts` (already async); tests are re-aimed from v3 on-disk assertions to v4 while keeping semantic assertions (spec §4.8).

**Tech Stack:** TypeScript (NodeNext, `node:` imports), vitest, Node `fs/promises` + streams + `node:crypto` sha256. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-24-pure-ts-checkpoint-store-design.md` (approved; §8 decisions are binding unless the user vetoes during review)

## Global Constraints

- Warning codes and detail semantics unchanged; version-gate table is spec §4.5 verbatim — load never throws for too-new stores, later operations throw `UnknownStoreVersionError` via the usable assertion.
- `DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024`; retained checkpoints cap 100. Capture aborts mid-copy when the cap is exceeded (spec §8.7, stricter than Rust).
- Per-session promise-chain serialization; operation errors reject to the caller **and** must not poison the chain (spec §4.3). Single-process assumption (parity with current Rust).
- Files keys are absolute path strings **as-is, no case folding**; parent pin (realpath) is the only case-normalizing check.
- Code comments English; conventional-commit subjects when committing. **No `git commit` or `git push` without the user's explicit permission** (AGENTS.md) — every task ends with changes in the working tree; commit steps are intentionally omitted from this plan.
- `engines.dsh` and peer ranges unchanged by this work (release/version-range is a separate task). Typecheck target remains DSH `0.4.0-alpha.1` types.
- One logical change at a time: run the task's tests + `npm run typecheck` before moving to the next task.

## Review Focus

1. **Same-size, same-mtime content change** — the stat fast path (size equal, live mtime ≤ row mtime) will miss it. Accepted risk with parity to Rust (spec §8.4); Task 4 pins the shortcut behavior with an explicit mtime-manipulation test so the behavior is documented, not accidental.
2. **Windows `lstat().nlink` semantics** — the hardlink-untrackable rule (nlink must be 1) depends on fields Node may not populate on Windows. Task 2 must probe this on the dev machine; if `nlink` is absent/unreliable, fall back to treating nlink as 1 and note it in code (divergence recorded, spec-aligned).
3. **v3 directory at load** — must yield `store-format-unsupported` and physically delete the old `meta.json` (deadlock regression, spec §4.5). Task 3 owns the regression test.
4. **Concurrent stage/commit interleaving on the promise chain** — second stage of the same path must reuse the first preimage; discard of one token must not delete a staging file another token references. Task 5 tests pin both.
5. **Manifest write failure mid-batch** — memory state rolls back, `current` stays unset, no partial checkpoint becomes visible (spec §4.2). Task 4 tests it by making `manifest.json` an unwritable path (directory in its place).

---

### Task 1: v4 contract types + manifest codec

**Files:**
- Modify: `src/store/contract.ts`
- Create: `src/store/manifest.ts`
- Test: `tests/store-manifest.test.ts` (new)

**Interfaces:**
- Consumes: nothing.
- Produces (all later tasks rely on these exact names):
  - `contract.ts`: `FileState { v: number; blob: string | null; size?: number; mode?: number; parent?: string; mtimeMs?: number }` where `blob` is 64-char lowercase hex sha256 or null; `Checkpoint { messageId: string; time: number; files: Record<string, FileState> }` (no `store` field).
  - `manifest.ts`: `interface StoreMeta { store: number; sessionFormat: number }`, `interface Manifest { store: 4; checkpoints: Checkpoint[] }`.
  - `parseMeta(raw: unknown): StoreMeta | null` — positive safe integers only.
  - `serializeMeta(meta: StoreMeta): string`.
  - `parseManifest(raw: unknown): Manifest | null` — `store === 4`; each checkpoint: non-empty string `messageId`, finite non-negative `time`, `files` object whose keys are absolute paths (reject drive-relative like `C:foo` and relative) mapping to valid FileState (v positive safe int; blob null ⇒ no `size` key; blob non-null ⇒ hex64 and safe non-negative int size; `mode` ≤ `0o7777` when present; `parent` non-empty string when present; `mtimeMs` finite non-negative when present).
  - `serializeManifest(m: Manifest): string`.
  - `safeFileId(value: string): string` and `safeSessionId(value: string): string` — per-code-unit replacement of illegal chars with `_` (see spec §4.2); empty/`.`/`..` → `'session'` for the latter.
  - `blobFileName(hash: string): string` → `<aa>/<hash>` relative path pieces returned as `{ shard: string; name: string }`? Keep it simple: export `blobRelPath(hash: string): string` returning `aa/hash` with forward slashes.

- [ ] **Step 1: Write the failing tests**

```ts
it('round-trips meta and manifest', () => {
  const m: Manifest = { store: 4, checkpoints: [{ messageId: 'm1', time: 3, files: { '/ws/a.txt': { v: 1, blob: 'a'.repeat(64), size: 5, mode: 0o644, mtimeMs: 9 } } }] }
  expect(parseManifest(JSON.parse(serializeManifest(m)))).toEqual(m)
})
it('rejects invalid shapes', () => {
  expect(parseMeta({ store: 4.5, sessionFormat: 4 })).toBeNull()
  expect(parseManifest({ store: 3, checkpoints: [] })).toBeNull()
  expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { 'rel/path': { v: 1, blob: null } } }] })).toBeNull()
  expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { '/w/a': { v: 1, blob: 'XYZ', size: 1 } } }] })).toBeNull()
  expect(parseManifest({ store: 4, checkpoints: [{ messageId: 'm', time: 0, files: { '/w/a': { v: 1, blob: null, size: 3 } } }] })).toBeNull()
})
it('sanitizes ids by replacing illegal code units', () => {
  expect(safeSessionId('a/b')).toBe('a_b')
  expect(safeSessionId('会')).toBe('__')
  expect(safeSessionId('..')).toBe('session')
  expect(safeSessionId('')).toBe('session')
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/store-manifest.test.ts`
Expected: FAIL — module not found / type errors.

- [ ] **Step 3: Implement contract changes + `manifest.ts`**

Update `contract.ts`: `FileState.blob` comment + type stays `string | null` (hex64 enforced by codec, not the type), add `mtimeMs?`, remove `store: 3` from `Checkpoint`. Implement `manifest.ts` per Interfaces above; validation helpers mirror `format.rs:120-211` numeric bounds (positive safe integer = `Number.isSafeInteger(x) && x > 0`, etc.) without the JS-semantics mirroring machinery.

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run tests/store-manifest.test.ts && npm run typecheck`
Expected: PASS. (Pre-existing failures elsewhere from `Checkpoint.store`/blob-name references are expected until Tasks 3–6 land; do not fix them here, but record the list.)

---

### Task 2: fs primitives

**Files:**
- Create: `src/store/fs.ts`
- Test: `tests/store-fs.test.ts` (new)

**Interfaces:**
- Consumes: nothing.
- Produces (engine task relies on these exact signatures; all async unless noted):
  - `atomicWriteJson(file: string, json: string): Promise<void>` — write to `<file>.tmp` in same dir (unlinking a pre-existing temp **without following it**: `rm` the temp path first, then write with `wx`), then `rename`.
  - `removeFileForce(path: string): Promise<void>` — `rm` non-recursive, ENOENT tolerated; given a symlink it removes the link itself.
  - `removePathForce(path: string, recursive: boolean): Promise<void>`.
  - `realpathOf(path: string): Promise<string>` — `fs.realpath` + strip `\\?\` / `\\.\` verbatim prefixes.
  - `lexicalNormalize(path: string): string` and `absoluteNormalized(path: string): string | null` (null when not absolute after normalization; port `fs.rs:54-77`).
  - `nearestExistingAncestor(dir: string): Promise<string | null>` (port `fs.rs:106-119`).
  - `locationPin(path: string): Promise<string | null>` — realpath of parent dir (port `fs.rs:144-161`).
  - `parentStillMatches(path: string, recorded: string | null | undefined): Promise<boolean>` (port `fs.rs:162-188`).
  - `isUnsafeTarget(path: string): Promise<boolean>` — true when target exists as symlink per `lstat` (port `fs.rs:229-235`).
  - `isTrackableFile(stats: Stats): boolean` — regular file and not hardlinked (`stats.nlink === 1` when nlink is a number; see Review Focus 2).
  - `modeOf(stats: Stats): number` — POSIX `stats.mode & 0o7777`; on win32 map readonly bit only (port `fs.rs:236-254`).
  - `chmodBestEffort(path: string, mode: number): Promise<void>` — swallow errors; win32 sets/clears readonly only (port `fs.rs:283-297`).
  - `compareUtf8(a: string, b: string): number` — Buffer byte-order comparison (port `fs.rs:19-21`).
  - `dirSizeAndLastActive(dir: string): Promise<{ size: number; lastActiveMs: number }>` — recursive, skips `.tmp` entries, includes directory mtimes, silent on errors (port `fs.rs:313-344`).
  - `interface CopyHashResult { hash: string; size: number; mtimeMs: number; mode: number }`
  - `class OverCapError extends Error { readonly code = 'oversized' }`
  - `copyWithHash(source: string, destTemp: string, maxFileBytes: number): Promise<CopyHashResult>` — stream pipeline source→(hash tee)→destTemp opened `wx`; count bytes and abort (destroy stream, remove temp) with `OverCapError` when exceeding a positive `maxFileBytes`; `mtimeMs`/`mode` from `stat(source)` taken **before** copying. `maxFileBytes <= 0` disables the cap.
  - `hashFile(path: string): Promise<string>` — streaming sha256 hex.
  - `copyExclusive(source: string, destTemp: string): Promise<number>` — `removeFileForce(destTemp)` first, then `copyFile` with `COPYFILE_EXCL` (retry once with `COPYFILE_FICLONE | COPYFILE_EXCL`); returns bytes copied. Never follows a pre-existing symlink at destTemp because it was unlinked.

- [ ] **Step 1: Write the failing tests**

Cover with `mkdtemp` fixtures: atomic write replaces content and leaves no `.tmp`; atomic write does not follow a symlink planted at the temp path (target file unchanged); `copyWithHash` yields sha256 matching `crypto.createHash` of fixture content and throws `OverCapError` past a tiny cap leaving no temp file; `copyExclusive` onto a temp path that is a symlink replaces the link, target untouched; `compareUtf8` orders `['b','ä','a']` by bytes; `safe_`… (no, sanitizers are Task 1) `dirSizeAndLastActive` ignores `.tmp` files' size.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/store-fs.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `fs.ts`**

Port from `native/store/src/fs.rs` function-by-function (the Rust comments name the invariants; keep them as English comments). Probe Windows `lstat().nlink` on this machine first (tiny node script); record the outcome in a comment at `isTrackableFile`.

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run tests/store-fs.test.ts && npm run typecheck`
Expected: PASS for this file (other pre-existing failures unchanged).

---

### Task 3: Engine part 1 — session loading, version gate, GC skeleton, read-only methods

**Files:**
- Create: `src/store/store.ts` (will gain the remaining methods in Tasks 4–6; this task implements `constructor`, `isLoaded`, `exists`, `readStoreVersion`, `loadSession`, plus internal machinery)
- Modify: `src/store/index.ts` (export `SnapshotStore` from `./store.ts`; keep exporting from `./rust.ts` **removed** only in Task 7 — for now export both? No: switch the export now and delete `rust.ts` in Task 7 after the engine is complete. To keep the tree compiling between tasks, this task updates `index.ts` to export from `./store.ts` and adds `// TODO(task-7)`… instead: keep `rust.ts` file but stop exporting it; host breaks until Task 6 — acceptable mid-plan state on a feature branch, but `npm run typecheck` must pass at every task end, so this task stub-implements the remaining methods with the current empty-result behavior **inside `store.ts`**, marked for replacement in Tasks 4–6.)
- Test: adapt `tests/store-warnings.test.ts` and the version-gate portions of `tests/checkpoint-store.test.ts` (see Step 1)

**Interfaces:**
- Consumes: Task 1 (`parseMeta`, `serializeMeta`, `parseManifest`, `serializeManifest`, `safeSessionId`, types), Task 2 (all fs primitives).
- Produces:
  - `class SnapshotStore` with the exact public signatures of current `rust.ts`:
    - `constructor(root: string, opts?: SnapshotStoreOptions)` — no `available`/`unavailableReason` fields (Task 7 removes the host branch; spec §4.6).
    - `isLoaded(sessionId: string): boolean` (sync).
    - `exists(path: string): Promise<boolean>`.
    - `readStoreVersion(sessionId: string): Promise<number | null>` — direct meta read, no session chain, no in-memory state (parity).
    - `loadSession(session: StoreSession, opts?: { force?: boolean }): Promise<{ warnings: StoreWarning[] }>` — full §4.4/§4.5 semantics.
    - Remaining methods present as stubs returning today's empty results (`createCheckpoints`/`captureFirstTouch` → `{recorded:false…}` shapes, `preview`/`restoreAfter` → `noCheckpoint:true`, `pruneStale` → zero report, `stageFirstTouch` → `{staged:false, token:null}`), replaced by Tasks 4–6.
  - Internal (not exported): `SessionState { order: Checkpoint[]; current: Checkpoint | null; unavailableVersion: { version: number; source: string } | null; lastTime: number; staged: Map<string, StagedCapture>; loaded: boolean }`, `StagedCapture { path: string; checkpointRef: Checkpoint; hash: string | null; stagingFile: string | null; size?: number; mode?: number; parent?: string; mtimeMs?: number }`, per-session chain `runExclusive<T>(sessionId, fn): Promise<T>` (rejects to caller, chain continues), `legacyWarned: Set<string>`, `stageSeq: number`.
  - `assertUsable(state, sessionId)`: if `unavailableVersion` set, throw `new UnknownStoreVersionError(version, source)`.

- [ ] **Step 1: Adapt the version-gate/warning tests first (red)**

In `tests/checkpoint-store.test.ts`, update the on-disk fixtures/assertions touched by loading: meta corruption cases now assert `manifest.json`/`blobs/` handling per spec §4.5 table; `readStoreVersion` expectations `3`→`4` for freshly written stores; keep every warning **code** and too-new behavior assertion (load succeeds → warning `store-too-new`; create/preview/restore reject with `UnknownStoreVersionError`). Add the §4.5 deadlock regression: seed a v3 directory (meta `{store:3,...}` + `checkpoints/`), load (expect `store-format-unsupported`), then `createCheckpoints` in Task 4 will write v4 — for this task assert only that after load the old `meta.json` is gone and `readStoreVersion` returns null… then a second load returns no warnings. In `tests/store-warnings.test.ts`, adjust any temp-layout references to v4 names.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/checkpoint-store.test.ts tests/store-warnings.test.ts`
Expected: FAIL (stubs + old expectations mismatch in the untouched parts too — record baseline).

- [ ] **Step 3: Implement loading machinery in `store.ts`**

Port `load_locked`/`discard_new_storage`/`ensure_meta`/`gc` (gc runs at load when state was (re)loaded: delete unreferenced blobs + `*.tmp` + staging orphans, keeping the §4.4 retention set = manifest refs ∪ staged refs), `reset_state` (not stageSeq), monotonic `last_time` restore, legacy-warned set, trim-to-100 with immediate manifest rewrite when trimming changed anything. `exists`: `lstat` follows link like current (port store.rs:350-356: ENOENT→false, other errors throw). `readStoreVersion`: read meta file, `parseMeta` → `store ?? null` (invalid meta → null, parity with store.rs:1449-1459 — verify against Rust and match).

- [ ] **Step 4: Run adapted tests + typecheck**

Run: `npx vitest run tests/checkpoint-store.test.ts tests/store-warnings.test.ts && npm run typecheck`
Expected: version-gate/warning tests PASS; remaining checkpoint-store failures only from the not-yet-implemented write/restore methods (Tasks 4–6) — list them before proceeding.

---

### Task 4: Engine part 2 — createCheckpoints, capture, staging lifecycle, abandon

**Files:**
- Modify: `src/store/store.ts`
- Test: `tests/checkpoint-store.test.ts` (capture/stage/commit sections, crash-residue and rollback cases re-aimed to v4 layout)

**Interfaces:**
- Consumes: Tasks 1–3 (state, chain, codec, fs primitives, `assertUsable`).
- Produces (replacing stubs):
  - `createCheckpoints(sessionId, sessionVersion, messageIds): Promise<{ warnings }>` — empty batch returns `{warnings: []}` **before** assertUsable (parity store.rs:800-804); otherwise: assert usable, ensure meta, for each new messageId (skip ids already present) build dense rows via the recheck logic (`scan_files`/`recheck_row` port: new path → capture-or-null row; tracked path → stat fast path then copy-hash compare), monotonic time `max(now, lastTime+1)`; persist manifest atomically; failure → roll back in-memory `order`/`current` snapshot and rethrow/warn per current semantics; on success trim+GC per §4.4. Version numbers: per-path counter = max existing `v` for that path across retained checkpoints + 1, never reused including null rows (when trimming drops the max row, keep a per-session `nextVersionByPath` in memory seeded at load from manifest — port the invariant, not the file layout).
  - `captureFirstTouch(sessionId, path): Promise<{ recorded, warnings }>` — single chain slot; records into `current` only (when current is null → `{recorded:false}`), port store.rs:877-893 semantics.
  - `stageFirstTouch(sessionId, path): Promise<{ staged, token, warnings }>` — port store.rs:894-1034 with token = `${stageSeq}` string (monotonic, survives reload via in-memory counter only — parity: tokens are not durable); same-path second stage reuses existing StagedCapture (new token aliasing the same capture object is **not** allowed to create a second staging file; implement token→capture map where multiple tokens may reference one capture, discard decrements refs); missing file → capture with `hash: null`, no staging file.
  - `commitFirstTouch(sessionId, token): Promise<{ recorded, warnings }>` — locate capture; if its checkpointRef was trimmed from `order` → cleanup + `{recorded:false}`; else rename staging→blob slot (or reuse existing blob by hash), write the row into checkpointRef, persist manifest, clear staged entry when refs hit zero.
  - `discardFirstTouch(sessionId, token): Promise<void>` — no assertUsable; decrement refs, delete staging file at zero.
  - `abandonCurrent(sessionId): Promise<void>` — no assertUsable; `current = null` (parity; check Rust for staged cleanup expectations and match).

- [ ] **Step 1: Adapt/write failing tests**

Re-aim checkpoint-store sections: version-file assertions (`/@v1$/`, `versions/`) become blob assertions (`blobs/<aa>/<64hex>` exists, shared blob for identical content at two paths); crash-residue fixtures become `manifest.json.tmp`/`blobs/ab/crashed.tmp` planted files **that load tolerates and GC removes**; rollback test: make `manifest.json` path a directory → `createCheckpoints` fails, subsequent `captureFirstTouch` records nothing (`current` null) — this pins Review Focus 5. Add the new dedup test (spec §4.8): two paths, identical content → exactly one blob file under `blobs/`. Pin Review Focus 1: file edited same-size with mtime forced ≤ row mtime via `utimes` → fast path reuses row (documented behavior).

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/checkpoint-store.test.ts`
Expected: FAIL in capture/stage/commit sections; load sections from Task 3 still pass.

- [ ] **Step 3: Implement**

Port `create_checkpoints`, `capture_first_touch`, `stage_first_touch`, `commit_first_touch`, `discard_first_touch`, `cleanup_orphan_blob`, `abandon_current`, `scan_files`, `recheck_row`, `content_unchanged`, `write_version` from store.rs with the substitutions of spec §4.3 (hash identity instead of byte compare; mtime fast path with mode/parent refresh; cap abort via `OverCapError` → treat as oversized branch of recheck).

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run tests/checkpoint-store.test.ts && npm run typecheck`
Expected: capture/stage sections PASS; preview/restore sections still failing (Task 5).

---

### Task 5: Engine part 3 — preview & restore planning/execution

**Files:**
- Modify: `src/store/store.ts`
- Test: `tests/checkpoint-restore.test.ts` (re-aim `versions/` fixtures to `blobs/`), `tests/lifecycle-roundtrip.test.ts` (checkpoint listing/utimes → manifest/blobs)

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces:
  - `preview(sessionId, messageId): Promise<{ files: readonly FileImpact[]; skipped: readonly SkippedPath[]; noCheckpoint: boolean }>` — assert usable; unknown messageId → `noCheckpoint: true` empty (verify parity vs store.rs:1307-1333); plan per spec §4.3 (iterate latest checkpoint's keys; row = target row else first_row_after; guard order parent→unsafe→oversized; missing blob = `failed` in restore / excluded-with-warning in preview exactly as Rust `plan_locked` populates the plan — port, don't reinterpret); sort files+skipped by `compareUtf8`.
  - `restoreAfter(sessionId, messageId): Promise<RestoreOutcome>` — assert usable; execute plan: restore rows via temp-in-target-dir + `copyExclusive` (FICLONE retry inside) + size verify + rename (readonly chmod-retry) + `chmodBestEffort(mode)`; delete rows via `removeFileForce`; blob missing/size mismatch → `failed[]` with message parity (`记录的版本缺失或大小错误` — read the exact Rust string at store.rs:1219-1240 and reuse subject text); skipped order = plan order with failures appended (port store.rs:1355-1368).

- [ ] **Step 1: Adapt failing tests**

checkpoint-restore: replace `versions/` deletion fixture with deleting the blob file mid-plan → expect `failed[]`; truncate-blob case → size mismatch `failed[]`; posix temp-symlink test now plants symlink at the temp name pattern the implementation uses (read it from code after Step 3 — adapt fixture to the chosen temp naming `<target>.rewind-tmp-<pid>-<counter>` or whatever Step 3 picks; assert the symlink target file is untouched). lifecycle-roundtrip: replace `checkpoints/*.json` listing with manifest parse via Task 1 codec; replace directory `utimes` on `checkpoints/` with `utimes` on the session dir (its mtime drives prune — Task 6).

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/checkpoint-restore.test.ts tests/lifecycle-roundtrip.test.ts`
Expected: FAIL in restore/preview sections.

- [ ] **Step 3: Implement `plan` + `preview` + `restoreAfter`**

Port `plan_locked` (store.rs:1143-1306), `first_row_after` (1131-1141), `apply_restore` (1403-1447) with blob-path resolution `blobs/<aa>/<hash>` and `hashFile` for the live-same check (mtime shortcut first). Pure planning code must not touch the filesystem except the documented stat/hash probes.

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run tests/checkpoint-restore.test.ts tests/lifecycle-roundtrip.test.ts && npm run typecheck`
Expected: PASS.

---

### Task 6: Engine part 4 — pruneStale (store-level)

**Files:**
- Modify: `src/store/store.ts`
- Test: new `tests/store-prune.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3 (`safeSessionId`, `dirSizeAndLastActive`, session registry).
- Produces:
  - `pruneStale(opts: { keepActiveId?: string; maxAgeDays: number; dryRun?: boolean }): Promise<PruneStaleReport>` — port store.rs:1461-1558 + `forget_missing_sessions`: non-finite or negative `maxAgeDays` → `RangeError`; scan `<root>` entries (skip `.tmp` names), compare `safeSessionId(dirName)`… (parity: keepActiveId compared after safeSessionId of the id vs directory name — read store.rs:1502 and port exactly); delete whole session dirs older than cutoff via `removePathForce(dir, true)`; update in-memory registry (forget deleted, loaded=false); report counts/bytes per contract. Runs on its own global chain, not per-session chains (spec §6 accepted race).

- [ ] **Step 1: Write failing tests**

Seed three session dirs (fresh, old via `utimes` on dir + a file inside, active-id) using a real `SnapshotStore` for one of them; assert: dryRun deletes nothing and reports wouldFree; real run deletes old only, `kept`/`remainingBytes` consistent, deleted session `isLoaded` false afterwards; `maxAgeDays: -1` and `NaN` reject `RangeError`; a `.tmp`-only dir older than cutoff is not counted/deleted (parity with dir scan skip).

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/store-prune.test.ts`
Expected: FAIL (stub returns zeros).

- [ ] **Step 3: Implement `pruneStale` + registry forget**

- [ ] **Step 4: Run tests + typecheck**

Run: `npx vitest run tests/store-prune.test.ts tests/snapshot-cleanup.test.ts && npm run typecheck`
Expected: PASS.

---

### Task 7: Facade switch, delete `rust.ts`, remove available branch

**Files:**
- Delete: `src/store/rust.ts`
- Modify: `src/store/index.ts` (already switched in Task 3 — here remove any remaining stub comment), `src/index.ts` (remove `if (!store.available)` branch ~L736-737 and its log line)
- Test: `tests/checkpoint-store.test.ts` (delete unavailable-describe; replace with an always-available sanity assertion), `tests/store-boundary.test.ts` (native source assertions → assert host imports only via facade and `src/store/store.ts` has no `node:` imports outside the allowlist `node:fs`, `node:fs/promises`, `node:path`, `node:crypto`, `node:stream`… — read current boundary test and re-aim its intent: store dir contains no DSH/host imports)

**Interfaces:**
- Consumes: Tasks 3–6 (complete engine).
- Produces: compile-clean tree with a single `SnapshotStore` implementation; `grep -rn "from './rust" src/` empty; `grep -rn "store.available" src/` empty (client `files.available` in `src/client/*` is a different concept and stays).

- [ ] **Step 1: Adapt tests (red)**

Remove/replace the unavailable describe block; store-boundary re-aimed. Run to confirm failures are only these.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/checkpoint-store.test.ts tests/store-boundary.test.ts`
Expected: FAIL on the adapted assertions only.

- [ ] **Step 3: Delete `rust.ts`, remove the available branch in `src/index.ts`**

Check `src/engine.ts`/`src/snapshot-cleanup.ts` for any `available` references on the store (grep) and remove/adjust. Also delete the now-dead `BridgeError`-era comments anywhere referencing the native shell in `src/store/contract.ts` if present.

- [ ] **Step 4: Full unit run + typecheck**

Run: `npx vitest run && npm run typecheck`
Expected: all tests PASS (native-dependent skips in package-layout still present until Task 8); typecheck clean.

---

### Task 8: Build chain & CI removal of native

**Files:**
- Delete: `native/` (whole tree), `scripts/build-native.mjs`, `scripts/verify-native-prebuilds.mjs`
- Modify: `scripts/build.mjs` (remove native staging block ~L114-137 and the count in the final log line L170), `package.json` (scripts per spec §4.7), `.github/workflows/ci.yml`, `.github/workflows/publish.yml`, `tsconfig*.json` (only if they reference native paths — check)
- Test: `tests/package-layout.test.ts` (remove native addon describe ~L135-148)

**Interfaces:**
- Consumes: Task 7 (engine complete; build no longer needs addons).
- Produces: `npm run build` emits only `lib/index.js`, `lib/client.js`, `lib/types/`; `npm run check:prebuilt` semantics become the full `check` (update `check` script to `typecheck && build && test && verify:host && pack --dry-run --ignore-scripts`); `prepack` = `build`.

- [ ] **Step 1: Adapt package-layout test (red), then run**

Run: `npx vitest run tests/package-layout.test.ts`
Expected: FAIL (native assertions).

- [ ] **Step 2: Remove native from build + package.json**

Delete files listed above; edit `build.mjs` and `package.json` scripts. In `ci.yml` remove rust-toolchain setup steps; in `publish.yml` restructure: drop `build-native` matrix jobs and their consumers, keep tag/version/pack/publish flow (read the workflow end-to-end before editing; this is a restructure, not line deletion).

- [ ] **Step 3: Adapt the test, rebuild, run full gate**

Run: `npm run check`
Expected: PASS end-to-end on this machine with no cargo present (`ls ~/.cargo` absent is the proof environment).

---

### Task 9: Fixtures, remaining test re-aims, docs sync

**Files:**
- Create: `tests/fixtures/store-v4/` (generated by the new implementation: a scripted two-checkpoint session, keeping the v3 fixture's `/__rewind_fixture_ws__` recorded-workspace convention from `tests/store-fixture.test.ts`)
- Delete: `tests/fixtures/store-v3/`
- Modify: `tests/store-fixture.test.ts` (expect `readStoreVersion` = 4, same preview expectation), `docs/format.md` (v4 layout/version-gate/GC), `docs/contracts/store.md` (format details), `AGENTS.md` (layout lines for `native/store/` and `src/store/rust.ts` → TS store), `docs/architecture.md` if it names the native core (grep)

**Interfaces:**
- Consumes: Tasks 1–8.
- Produces: green suite with no v3 references (`grep -rni "store-v3\|native/store\|lib/native" tests docs AGENTS.md` returns only historical mentions the user approves); docs describe v4.

- [ ] **Step 1: Rewrite store-fixture test to v4 (red against old fixture)**

- [ ] **Step 2: Generate the v4 fixture with the real implementation**

Write a throwaway node script (in `scripts/`? no — run from a temp dir via `node --experimental-strip-types`… simpler: a vitest-free script under `%TEMP%` importing the built `lib/` store) that creates the fixture store, then copy it into `tests/fixtures/store-v4/`. Record the generation steps in the fixture dir as `README.md` (fixture provenance). Delete `store-v3` only after the new test passes against the v4 fixture.

- [ ] **Step 3: Docs sync**

`docs/format.md`: replace v3 layout sections (naming, version-chain, discard/GC semantics) with v4 equivalents mirroring spec §§4.2–4.5; keep section anchors other docs link to where feasible. `docs/contracts/store.md`: update store-format details. `AGENTS.md` layout: `src/store/contract.ts`, `src/store/store.ts` — public types/errors and the TS store engine; drop the `native/store/` bullet. Grep `docs/` for `native` store references and fix each.

- [ ] **Step 4: Final verification**

Run: `npm run check && node scripts/verify-host.mjs`
Expected: all PASS. Also run a manual smoke: `node -e` against built `lib/` creating a store, checkpoint, preview, restore in a temp workspace (the test suite covers this; smoke proves the packed artifact path — `npm pack --dry-run` output from `check` already lists tarball contents; eyeball that `lib/native` is absent).

---

## Self-Review Notes

- **Spec coverage:** §4.1 → Tasks 1–3; §4.2 → Tasks 1–3 (layout), 4 (rollback); §4.3 → Tasks 2 (fs sub-bullets), 4 (staging/stat/capture), 5 (plan/restore); §4.4 → Tasks 3 (load/GC/trim) + 6 (prune); §4.5 version-gate table → Task 3 Step 3 + regression in Task 3 Step 1; §4.6 → Task 7; §4.7 → Tasks 8 (build/CI) + 9 (docs); §4.8 → distributed (adaptations in Tasks 3–6, prune tests Task 6, fixture Task 9); §5 performance → Task 2 (streaming, FICLONE) + Task 4 (fast path); §6 risks → Review Focus + Task 2 nlink probe + Task 3 spec table; §8 decisions → Tasks 3 (§8.1–3, §8.5–6), 4 (§8.4, §8.7), 5 (§8.8–9).
- **Type consistency:** `SnapshotStore` public signatures copied verbatim from `rust.ts` into Task 3 Interfaces; `Manifest`/`StoreMeta` defined once in Task 1 and consumed unchanged; `OverCapError` defined in Task 2, consumed in Task 4.
- **Known mid-plan state:** Tasks 3–6 stub/replace methods progressively; `npm run typecheck` must stay green each task, full suite green only from Task 7. No task requires a commit (AGENTS.md rule) — the plan's tasks are independently reviewable as working-tree deltas.
- **Open item deliberately left to builder (spec §6):** checkpoint ordering tiebreak for equal `time` — Task 3 implementer picks (array order + messageId tiebreak recommended) and records it in code comments + spec §6 follow-up note in Task 9 docs sync.
