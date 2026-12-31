# Durable format

The on-disk format of the dsh-rewind checkpoint store, pinned as a spec. The
implementation is pure TypeScript under `src/store/` (`manifest.ts` codec and
validation, `store.ts` lifecycle, `fs.ts` byte-level guarantees); this document
is the reference for what readers may rely on and what a future incompatible
change must do. If the code and this spec disagree, the code wins and this spec
is a bug.

## State root

The store root defaults to `<dsh home>/rewind-snapshots/` — the dsh data
directory (`~/.dsh/rewind-snapshots/` when `$DSH_HOME` is unset, resolved by the
host via `resolveDshHome`) — and is overridden by the `snapshotDir` plugin
config. The plugin reads no environment variable of its own. It is a sibling of
the workspace, never a subtree of it. Deleting the root only removes file
checkpoints and their blobs; the store rebuilds from scratch.

```
<root>/
└── <sessionId>/                        # safeSessionId(sessionId)
    ├── meta.json                       # store format + DSH session format
    ├── manifest.json                   # every retained checkpoint, in order
    ├── blobs/
    │   ├── 44/
    │   │   └── 444e0fff…(sha256)       # content-addressed file bytes
    │   └── …
    └── staging/
        └── stage-<seq>                 # staged first-touch preimages
```

Old snapshot members may exist in the same session directory; this build never
reads them (see [Old data](#old-data)).

- `sessionId` is sanitized to `[a-zA-Z0-9._-]`; the bare values `.` and `..`
  (and the empty result) fall back to `session` (`safeSessionId`) so a hostile
  id cannot traverse out of the root.
- Every stored path is joined inside the session directory and nowhere else.
  A session directory that is itself a symbolic link is refused outright
  (see the load decision table): operations fail closed rather than
  following the link out of the root.
- Blob names are full SHA-256 hex digests (`[0-9a-f]{64}`), sharded by their
  first two hex digits under `blobs/`. Content is shared: identical bytes at
  any number of paths or checkpoints occupy exactly one blob file.

## `meta.json`

```jsonc
{ "store": 4, "sessionFormat": 4 }
```

- `store` is this plugin's store format. A value **above** the supported version
  makes the whole file store fail closed: nothing is read, written or restored,
  while conversation rewind keeps working.
- `sessionFormat` is the DSH session format (`session.header.version`) the
  manifests were anchored under. When it does not match the current session, the
  new storage is discarded.
- The file is written atomically (temp + rename) and is created at the first
  checkpoint, not for an empty session.

Load decision:

| On disk | Result |
| --- | --- |
| no session directory | empty store; nothing to do |
| session directory is a symbolic link | warn `session-dir-link`; refuse every operation on the session (nothing is read, written, discarded or restored — fail closed) |
| no `meta.json`, but storage traces exist (`manifest.json`, `blobs/`, `staging/`, or the v3-era `checkpoints/` / `versions/`) | warn `meta-missing`; discard the new storage |
| unreadable `meta.json` (an IO/permission error, not absence) | load fails; nothing is discarded |
| corrupt or structurally invalid `meta.json` | warn `meta-corrupt`; discard the new storage |
| `store > 4` | mark the session unavailable (fail-closed, `store-too-new` warning); storage is kept untouched |
| `store < 4`, or `sessionFormat` mismatch | discard the new storage and warn (`store-format-unsupported` / `session-format-mismatch`) |
| `manifest.json` missing, unparseable, or structurally invalid | warn `checkpoint-corrupt`; discard `manifest.json`, `blobs/` and `staging/` (meta stays) |
| valid | drop orphan checkpoints, sort, retain 100, rewrite the manifest if that changed it, GC |

"Discard the new storage" removes exactly `meta.json`, `manifest.json`,
`blobs/`, `staging/` and any v3-era `checkpoints/` / `versions/`; it never
touches old snapshot members (see [Old data](#old-data)). Discard is
fail-closed: a failed removal propagates and aborts the load, and the next
load retries the same branch.

## Store root marker

```jsonc
{ "store": 4 }
```

One `store-owned.json` at the store root marks the directory as this
plugin's own. It is written atomically (temp + rename) at the first
successful session load and at first session creation (backfill for stores
that predate the marker is the same write). The stale-session sweep
(`pruneStale`) treats it as a deletion gate:

- **Present and supported** (`store` parses and is not newer than this
  build): only session directories carrying a supported `meta.json` are
  eligible for deletion.
- **Absent** (legacy store predating the marker): the per-directory
  `meta.json` predicate above still applies, so foreign content in the root
  is never deleted.
- **Unreadable or newer format**: the sweep deletes nothing that round.

Eligible directories are additionally pinned under the realpath of the
store root before removal, so a sweep can never delete outside the root.

## Manifest file

One `manifest.json` per session holds every retained checkpoint in order:

```ts
interface Manifest {
  store: 4                    // must equal this store version
  checkpoints: Checkpoint[]   // sorted by (time, safeFileId(messageId)) on load
}

interface Checkpoint {
  messageId: string           // the DSH UserMessage.id; the lookup key
  time: number                // monotonic epoch-ms order key
  files: Record<string, FileState>
}

interface FileState {
  v: number                   // per-path version, positive, monotonic, never reused
  blob: string | null         // sha256 hex name; null = the file did not exist
  size?: number               // present exactly when blob is non-null
  mode?: number               // captured permission bits (0..0o7777)
  parent?: string             // parent-directory realpath at capture (location pin)
  mtimeMs?: number            // live mtime (epoch ms) observed at capture
}
```

Semantics:

- **Dense manifest.** Every path tracked at that message boundary has a row.
  `files` is the tracked set at that moment, not a delta against the previous
  message.
- **What the manifest means.** It is the state at the moment the step that
  claimed the message was admitted — before the step appended the message and
  before any model call or tool ran. A path first touched later in that step is
  appended to the current checkpoint (the batch's last message) with its
  **pre-touch** state and `v: 1`; `blob: null` records a creation. An earlier
  message in the same batch recovers it through the first-row-after fallback.
  The manifest is rewritten atomically, once per mutation, after any new blob
  bytes are already installed.
- **The key is the message id.** `agent/pre-step` runs before `user/message` is
  appended, so no seq exists at capture time. A reader maps a target seq to its
  `user/message` event, then to `data.id`, then to the checkpoint in the
  manifest.
- **`time`** is strictly increasing within a session and within one admitted
  batch (the writer clamps to `max(now, lastTime + 1)`). It orders the
  retention window and the first-row-after fallback. On load, checkpoints are
  sorted by `time`, then by `safeFileId(messageId)` in UTF-8 byte order as a
  tiebreak for hand-edited or damaged manifests.
- **`files` keys are absolute paths** as resolved by the session's own
  write-class tool calls.
- **`blob`** is the SHA-256 of the recorded bytes; `null` means the file did
  not exist at that point, so a restore deletes it. `size` is present exactly
  when `blob` is non-null. `v` advances only when the recorded state really
  changes (a new blob, or a transition to/from `null`), and is retained across
  `null` rows so a delete-then-recreate never reuses an earlier version
  number. Unchanged content reuses the previous row's blob (refreshing only
  `mode` / `parent`); the stat fast path additionally trusts an unchanged
  `(size, mtimeMs)` pair without re-hashing. A row whose blob slot is
  missing or short is never treated as unchanged, so the next capture
  reinstalls the missing bytes from the live file.
- **`parent`** is the location pin: where `dirname(path)` resolved at capture,
  or where a missing directory would resolve (the nearest surviving ancestor's
  realpath plus the missing segments). This build writes it on every row. A row
  without a pin is structurally readable but not actionable: restore planning
  skips it with reason `parent`, and never follows it.
- `mode` never decides an action; a permission-only difference is a no-op. It is
  applied, best-effort, only when content is restored.

Restore semantics — the target row, the first-row-after fallback for a path
first tracked later, the traversal set, and the skip reasons — are specified in
the [file-rewind tracking boundary](compat/tracking-boundary.md).

### Validation

The manifest is parsed **all-or-nothing**: any malformed checkpoint or row
invalidates the whole file (a partially trusted manifest could plan a wrong
action for a path it does not describe). Load then warns `checkpoint-corrupt`
and discards `manifest.json`, `blobs/` and `staging/`. Checkpoints whose
`messageId` is not present in the session log (orphans left by a crash between
the checkpoint write and the message append) are filtered out of the loaded
manifest instead; the rewritten manifest on disk reflects the filter.

Fields are validated as follows:

- `store` must equal `4`; `messageId` is a non-empty string; `time` is a
  finite, non-negative number; `files` is a plain object whose keys are
  absolute paths.
- `v` is a positive safe integer.
- `blob` is `null` or a string matching `[0-9a-f]{64}`. `size` must be absent
  when `blob` is `null`, and a non-negative safe integer otherwise.
- `mode`, when present, is an integer in `0..0o7777`.
- `parent`, when present, is a non-empty string.
- `mtimeMs`, when present, is a finite, non-negative number.

Unknown JSON fields are ignored. A blob that is missing, not a regular file,
or whose `stat().size` differs from `size` is a per-file failure at restore
time — never a reason to write or delete — unless the live file already
holds exactly the recorded bytes (hash match), which is a satisfied no-op:
nothing needs restoring, so nothing is reported.

## Blob store

A blob holds the raw bytes of one file content, addressed by those bytes:

- content is the file's bytes, stored verbatim (streaming copy, never through
  a JS string, so binary and non-UTF-8 content round-trips);
- the name is the SHA-256 hex digest of the content, stored at
  `blobs/<first-2-hex>/<digest>`;
- identical content — same path across checkpoints, or different paths —
  dedupes to the one file; a manifest row then only names the digest;
- capture streams the source to `blobs/incoming-<pid>-<instance-tag>-<seq>.tmp` while hashing
  and enforcing the per-file size cap; on completion the temp is discarded if
  the slot already exists, otherwise renamed into place. A blob is complete
  before any manifest references it. If a blob slot is later found missing
  or short at capture time, the unchanged check fails and the live bytes
  are re-copied, healing the slot at the next boundary;
- a first-touch preimage is first copied to `staging/<token>` (so the capture
  can be discarded without touching the blob store); committing installs it
  into its blob slot the same way, then persists the manifest.

The copy's size is recorded as `FileState.size`. A reader refuses a blob whose
size no longer matches.

## Write guarantees

- **Atomic JSON.** `meta.json` and `manifest.json` writes go to a sibling
  `<target>.<pid>.<random>.tmp` and are renamed over the target. A crash between the steps
  leaves only an inert temp — never a readable half-written target — and readers
  never select a `.tmp` file. Leftover temps are collected by GC.
- **Atomic blobs.** A blob is fully written (and hashed) under a temp name
  before it is renamed into its slot; a crash leaves an unreferenced temp or
  blob, never a manifest pointing at bytes that were never written.
- **Atomic restore.** A restore copies the blob to `<target>.dsh-rewind.tmp` in
  the target's own directory, verifies the copied size, then renames over the
  target; the recorded `mode` is reapplied best-effort afterwards (a read-only
  target gets one chmod-and-retry). The target is therefore either its old self
  or the complete new content, never half-written. A delete is an `unlink`
  after the location and target checks. Per-file failures are collected and the
  pass continues.
- **No fsync.** A power loss may lose the last rename. The next message boundary
  rebuilds the checkpoint and an unreferenced blob becomes GC garbage; a
  target file is still never left half-written.

## Retention and GC

The store keeps the newest **100** checkpoints per session, in manifest order.

After each new checkpoint (and each committed first-touch), and on load:

1. retain the newest 100 checkpoints;
2. compute `keep` = the union of every non-null `blob` referenced by a retained
   checkpoint and every staged capture's hash;
3. delete every file under `blobs/` that is not in `keep` (all `*.tmp` go,
   referenced or not), every `staging/` file no live capture owns, and
   leftover atomic-write temps (`manifest.json.*.tmp` / `meta.json.*.tmp`).

This is pure reference counting: a blob shared by several checkpoints lives
until the last retained checkpoint that references it is gone. There is no
first-version retention (the first-row-after fallback row always lies in the
window) and no journal pin — there is no journal. A crash during GC can only
leave garbage; it never deletes a referenced blob.

**Single-writer assumption.** One `SnapshotStore` instance must own a store
root at a time. Per-session chains and in-memory state are instance-local,
so two instances writing the same root can lose each other's manifest
updates, and one instance's GC can delete the other's staging files.
Temp names are unique per process and instance, so the failure mode is lost
updates and ENOENT on staged commits — never a torn manifest or a wrong
restore. The host creates exactly one store; embedders must do the same.
`pruneStale` runs on its own chain and may race an in-flight session
operation: a checkpoint created mid-sweep can fail (ENOENT) and roll back,
and a staged first-touch token can lose its staging file. Both fail safe
(the failure is surfaced, no wrong restore happens).

Load filters orphan checkpoints, retains the newest 100 (rewriting the
manifest when either changed anything), runs one GC, sets the tracked set from
the newest checkpoint, and leaves the current checkpoint undefined until the
next admitted step creates a new one.

The stale-session sweep (`pruneStale`) is a separate whole-directory operation
that does not read references, versions or the store marker; see
[snapshot auto-cleanup](snapshot-auto-cleanup.md).

## Old data

This build reads only `meta.json`, `manifest.json`, `blobs/` and `staging/`.
Old snapshot members — numeric anchor directories, `store`, `format`,
`rescue`, `journal-*` and the like — are never parsed, modified or deleted by
the load/discard branches. They may coexist with the current storage in the
same session directory and still count toward its size and activity. The v3
members (`checkpoints/`, `versions/`) are storage traces: the discard branches
remove them along with the v4 storage — there is no v3→v4 migration, so an
upgraded plugin discards a v3 store wholesale on first load (see the load
decision table). Only [the stale-session
sweep](snapshot-auto-cleanup.md) removes a whole session directory, legacy
members included; a one-time `legacy snapshot data ignored` warning is logged
on load.

## Versioning policy

`meta.store` and `meta.sessionFormat` are independent. A `store` above 4 fails
the file store closed while the conversation rewind still works; a lower store,
or a `sessionFormat` mismatch, discards the new storage only. A future
incompatible format raises `store` or moves the state root and ships an explicit
migration tool; this build performs no migration.
