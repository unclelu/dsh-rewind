# Release

## First release (manual, one-time)

Trusted Publisher can only be configured once the package exists, so the first
version is published locally:

```sh
npm login
npm publish --access public
```

The package is pure JS/TS (`lib/` built by esbuild via `prepack`); there are
no native prebuilds to stage.

- If prompted for `EOTP`: complete the browser auth link the CLI prints, or
  retry with a 6-digit code — `npm publish --otp=<code>`.
- A local publish carries no provenance (local path) — acceptable for the
  first version. Provenance is only available through the GitHub Actions
  workflow (see below); this fork publishes manually, never automatically
  on a tag push.

## Configure Trusted Publisher (npmjs.com, one-time)

Open `https://www.npmjs.com/package/dsh-rewind-plugin` → package **settings** →
**Trusted Publisher**:

| Field | Value |
| --- | --- |
| Provider | GitHub Actions |
| Organization or user | `SiriLee` |
| Repository | `dsh-rewind` (the GitHub repo, not the npm name) |
| Workflow filename | `publish.yml` |
| Environment | empty |
| Allowed actions | `npm publish` |

## Subsequent releases (manual dispatch)

[`publish.yml`](../../.github/workflows/publish.yml) is the single source of
truth for publishing. It declares **no tag trigger**: releases run by manually
dispatching the workflow (`workflow_dispatch`). This fork never publishes on
a tag push — and note the npm Trusted Publisher configuration still points
at the upstream repository (`SiriLee/dsh-rewind`), so before dispatching a
real publish from this fork, the npm-side trusted publisher must be
repointed at this repository first (see the workflow header comment).

Dispatch from the `v<version>` tag ref so the tag-gated steps run: the workflow
verifies the tag matches `package.json`, runs `npm run check`, extracts the
changelog block, publishes via OIDC with provenance, and creates the GitHub
Release. Dispatching from a branch publishes the package only (no GitHub
Release, no changelog extraction).

The dist-tag derivation is **version-driven**: the workflow derives the npm
dist-tag from the version in `package.json`, independent of branch. A stable
version publishes to `latest`; a pre-release publishes to the dist-tag named
by its pre-release identifier (e.g. `0.9.0-alpha.1` → `alpha`,
`0.9.0-rc.1` → `rc`). The dist-tag is never passed by hand.

The line being released determines the branch and the bump:

| Release | Branch | Bump | dist-tag |
| --- | --- | --- | --- |
| Stable patch (current line) | `release/<line>.x` | `npm version patch` | `latest` |
| Pre-release (next line) | `main` | `npm version prerelease --preid=alpha` | `alpha` |
| Stable (next line) | `main` | `npm version <next>` | `latest` |

A release is: push the branch, tag the release commit, then manually
dispatch `publish.yml` from that tag ref.

- The release commit is **`chore: release vX.Y.Z`**; the **lightweight `vX.Y.Z`
  tag** sits on it. Do **not** create the tag or GitHub Release first with
  `gh release create <tag>` (it tags the remote `main` head and breaks the
  tag/version match; the workflow creates the release itself).
- The release commit carries **both the version bump and the finished release
  notes** (rename `## [Unreleased]` to the version block;
  [`notes-template.md`](notes-template.md) has the format).
- On dispatch from the tag, the workflow verifies the tag matches
  `package.json`, runs `npm run check`, extracts the changelog block,
  publishes with `--provenance` (Sigstore) to the version-derived dist-tag,
  and creates a GitHub Release. It is **idempotent** — an already published
  version is skipped.
- CI (`.github/workflows/ci.yml`) runs the full `npm run check` gate; the
  tarball layout is guarded by `tests/package-layout.test.ts`.
- The GitHub Release body is **that block**, extracted by
  `node scripts/changelog-extract.mjs <tag>` and attached with `--notes-file`
  (`--latest` / `--prerelease` per version). The extraction runs **before** the npm
  publish and fails on a missing or inconsistent block.

## DSH version alignment

`engines.dsh` declares the DSH range the plugin is adapted to, and (since DSH
0.2.1-alpha.4) is the sole admission criterion: when it is present, DSH reads no
other range and admits the plugin only while it satisfies the runtime under
`includePrerelease` (see `docs/compat/audit.md`). The `@deepseek-ai/dsh-*` peers
mirror the same range — a host older than that release ignores `engines.dsh` and
reads them instead. The range is updated when it stops fitting: our own update
drops compatibility with older releases, or upstream makes a minor or major
change. `main` adapts only to the current line; an older DSH line is served by
the plugin release built for it.

The declaration is not the verification record: that is the Targeted version in
`docs/compat/audit.md`, moved each release by pointing the `@deepseek-ai/dsh-*`
devDependencies at the new version and running `npm run check`.

Peer and devDependency lines are independent: `devDependencies` always track the
latest verified release and run ahead, while the peers and `engines.dsh` declare
the admitted, actually adapted range and move only when it stops fitting. Vendor
peers (`@deepseek-ai/cordis`, `@deepseek-ai/schemastery`) move only together
with the `@deepseek-ai/dsh-*` entries of the same line, never independently; on
the dev line they follow the official DSH package declarations.

## Versioned-line release model

**One release targets one DSH version line.** The plugin's own version is
independent of the host; a release declares its DSH line through the peer
constraint, never through the plugin version.

The DSH line a release targets is the peer constraint, and its npm dist-tag is
derived from the version (see above), so this model does not track the plugin's
own version number.

**Versioning.** A DSH version-line break is a MAJOR bump (incompatible with the
prior DSH line). Within a line, MINOR/PATCH remain compatible.

**Branching (trunk-based).** `main` is the single integration and release line
and is always releasable. The currently-shipped stable is cut into a
`release/<version>.x` maintenance branch from its release commit. An older
shipped line keeps its branch and is maintained there; it is not carried forward
on `main`.

**Support window.** A DSH line is supported within a declared window. By
default the window runs until the next DSH line ships as `latest`; after that
the line leaves `main` and is no longer developed forward (see Branching
above).

**Bug-fix flow (forward-fix then backport).** A fix affecting multiple lines is
applied on `main` first, then backported to each release branch it affects. A
fix specific to one line is applied only on that line.
