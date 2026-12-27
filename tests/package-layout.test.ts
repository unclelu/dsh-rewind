/**
 * Publish-layout guard tests: the prebuilt tarball must stay portable and complete:
 *
 *  - `files` carries every install-time artifact and no repository-only doc;
 *  - the host bundle `lib/index.js` is external-clean: it imports only
 *    `@deepseek-ai/*` peers and `node:` builtins — no relative paths, no
 *    bare third-party dependencies that would break outside a checkout;
 *  - every `exports` subpath target exists on disk (prebuilt portability);
 *  - `devDependencies` never carry machine-local paths;
 *  - metadata that installers and the DSH registry read (main/types/dsh
 *    bundle patch/peer range) stays intact.
 *
 * The two prebuilt-artifact checks need `lib/`. A clean checkout has none, so
 * they skip there; `npm run check` builds before running this suite.
 */
import { access, readdir, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// fileURLToPath: `URL.pathname` keeps a leading `/` on Windows (`/E:/...`),
// which `join` turns into a bogus `E:\E:\...` root.
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const hasPrebuiltLib = await access(join(root, 'lib/index.js')).then(() => true, () => false)
const pkg: {
  name: string
  private?: boolean
  version: string
  main?: string
  types?: string
  type?: string
  icon?: string
  files?: string[]
  exports?: Record<string, unknown>
  scripts?: Record<string, string>
  dsh?: { bundle?: { patch?: string }; client?: { platform?: string; inject?: string[] } }
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  engines?: Record<string, string>
} = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

/** All specifiers imported by the prebuilt host entry. */
async function hostImports(): Promise<string[]> {
  const body = await readFile(join(root, pkg.main!), 'utf8')
  const specifiers: string[] = []
  for (const match of body.matchAll(/from\s+"([^"]+)"/g)) specifiers.push(match[1]!)
  return specifiers
}

async function exists(path: string): Promise<void> {
  await access(path)
}

describe('package layout', () => {
  it('ships every artifact the plugin needs at install time', () => {
    expect(pkg.name).toBe('dsh-rewind-plugin')
    expect(pkg.private).not.toBe(true)
    for (const entry of [
      'lib',
      'cordis.patch.yml',
      'docs/DETAIL.md',
      'docs/DETAIL.zh.md',
      'SECURITY.md',
      // Read by the harness as package resources, not only by the repository.
      'locale/*.json',
      'assets/icon.svg',
    ]) {
      expect(pkg.files, `files must include ${entry}`).toContain(entry)
    }
  })

  it('keeps repository-only documentation out of the tarball', () => {
    // `files` is an allowlist; the npm page renders the README itself and its
    // relative links resolve against the repository, so these need no bytes here.
    for (const entry of ['docs', 'assets/screenshots', 'CONTRIBUTING.md', 'CHANGELOG.md']) {
      expect(pkg.files, `${entry} must stay out of the tarball`).not.toContain(entry)
    }
  })

  it('exposes only declared entry points', () => {
    expect(pkg.main).toBe('lib/index.js')
    expect(pkg.types).toBe('lib/types/index.d.ts')
    expect(Object.keys(pkg.exports ?? {}).sort())
      .toEqual(['.', './client', './locale/*.json', './package.json'])
  })

  it('declares the display metadata the Plugins page reads', async () => {
    // The harness reads `icon` (a manifest-relative file, at most 256 KiB, one
    // of SVG/PNG/JPEG/WebP) and, through the exports map, `locale/<lang>.json`
    // carrying `meta.title` / `meta.description`.
    const icon = pkg.icon
    expect(icon).toMatch(/^\.\/(?!.*\.\.).*\.(svg|png|jpe?g|webp)$/)
    const bytes = await readFile(join(root, icon!.slice(2)))
    expect(bytes.byteLength).toBeLessThanOrEqual(256 * 1024)

    // Every shipped locale file is discovered from disk, so adding a language
    // needs no edit here. The two baseline locales must always be present.
    const localeDir = join(root, 'locale')
    const files = (await readdir(localeDir)).filter(file => file.endsWith('.json')).sort()
    expect(files).toEqual(expect.arrayContaining(['en.json', 'zh.json']))
    for (const file of files) {
      const raw = await readFile(join(localeDir, file), 'utf8')
      const locale = JSON.parse(raw) as { meta?: { title?: string; description?: string } }
      expect(locale.meta?.title, `${file} title`).toBeTruthy()
      expect(locale.meta?.description, `${file} description`).toBeTruthy()
      // Keep the shipped metadata uniform: two-space JSON plus a final newline.
      expect(raw, `${file} formatting`).toBe(`${JSON.stringify(locale, null, 2)}\n`)
    }
  })

  it('declares the DSH bundle patch and client injection', () => {
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(pkg.dsh?.client?.platform).toBe('web')
    expect(pkg.dsh?.client?.inject?.length).toBeGreaterThan(0)
    expect(pkg.peerDependencies?.['@deepseek-ai/cordis']).toBeDefined()
  })

  it.skipIf(!hasPrebuiltLib)('keeps the host bundle external-clean (no relative or bare imports)', async () => {
    const specifiers = await hostImports()
    expect(specifiers.length).toBeGreaterThan(0)
    for (const specifier of specifiers) {
      const allowed = specifier.startsWith('@deepseek-ai/') || specifier.startsWith('node:')
      expect(allowed, `unexpected host import: ${specifier}`).toBe(true)
    }
  })

  it.skipIf(!hasPrebuiltLib)('ships prebuilt artifacts behind every export and dsh reference', async () => {
    await exists(join(root, 'lib/index.js'))
    await exists(join(root, 'lib/client.js'))
    await exists(join(root, 'lib/types/index.d.ts'))
    await exists(join(root, 'lib/types/client/index.d.ts'))
    await exists(join(root, pkg.dsh!.bundle!.patch!))
  })

  it('never pins machine-local devDependency paths', () => {
    for (const [name, specifier] of Object.entries(pkg.devDependencies ?? {})) {
      const local = isAbsolute(specifier)
        || /^(?:file|link):/u.test(specifier)
        || /^[A-Za-z]:[\\/]/u.test(specifier)
      expect(local, `devDependency ${name} must not use a machine-local path: ${specifier}`).toBe(false)
    }
  })

  it('declares the adapted DSH range on the peer tuple', () => {
    // release.md: since DSH 0.2.1-alpha.4 `engines.dsh` is the sole admission
    // criterion, so it declares the whole range — the floor on the peer tuple
    // plus that tuple's next caret line as an exclusive bound. The comparison
    // is prerelease-aware (an alpha floor with rc devDependencies is drift,
    // even when the numeric tuple matches), and both sides are read from the
    // manifest, so the assertion survives a DSH line change without an edit.
    const floorOf = (range: string): string | undefined =>
      /^>=(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?) <\d+\.\d+\.\d+-0$/.exec(range)?.[1]
    const floors = Object.entries(pkg.peerDependencies ?? {})
      .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
      .map(([name, peerRange]) => floorOf(peerRange) ?? `unparsed:${name}:${peerRange}`)
    expect(new Set(floors).size, 'every dsh peer must name one floor').toBe(1)
    const floor = floors[0]!
    const [major, minor] = floor.replace(/-.*$/u, '').split('.')
    const ceiling = major === '0' ? `0.${Number(minor) + 1}.0-0` : `${Number(major) + 1}.0.0-0`
    const declared = pkg.engines?.dsh
    const parsed = /^>=(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?) <(\d+\.\d+\.\d+-0)$/.exec(declared ?? '')
    expect(parsed, `engines.dsh must bound the peer tuple, found ${String(declared)}`).not.toBeNull()
    expect(parsed?.[1]).toBe(floor)
    expect(parsed?.[2]).toBe(ceiling)
    // The devDependencies are the verification record: every dsh package must
    // pin exactly the declared floor, prerelease tag included.
    for (const [name, specifier] of Object.entries(pkg.devDependencies ?? {})) {
      if (!name.startsWith('@deepseek-ai/dsh-')) continue
      expect(specifier, `${name} must pin one exact version`).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
      expect(specifier, `${name} must pin the declared floor ${floor}`).toBe(floor)
    }
  })

  it('declares exactly the frozen peer set', () => {
    // The peer declaration set is frozen: adding or dropping a peer is a
    // deliberate manifest change, not drift. (Imports without peers are
    // intentional and out of scope here.)
    expect(Object.keys(pkg.peerDependencies ?? {}).sort()).toEqual([
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-client-connection',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-commands',
      '@deepseek-ai/dsh-client-ui-plugin-manager',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-fs',
      '@deepseek-ai/dsh-home-paths',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-settings',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-working-directory',
      '@deepseek-ai/schemastery',
    ])
  })

  it('declares exactly the frozen dsh devDependency set', () => {
    // The devDependency set is frozen alongside the peer set: adding or
    // dropping a dsh devDependency is a deliberate manifest change, not
    // drift. '@deepseek-ai/dsh-client-store' stays because retained
    // packages' type declarations import its types; every entry must pin
    // the floor exactly (asserted in the peer-tuple test above).
    expect(Object.keys(pkg.devDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/dsh-')).sort()).toEqual([
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-api-session-controller',
      '@deepseek-ai/dsh-attachment',
      '@deepseek-ai/dsh-client-commands',
      '@deepseek-ai/dsh-client-connection',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-store',
      '@deepseek-ai/dsh-client-ui-commands',
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-client-ui-plugin-manager',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-ui-session',
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-compaction',
      '@deepseek-ai/dsh-compaction-image-offload',
      '@deepseek-ai/dsh-error',
      '@deepseek-ai/dsh-fs',
      '@deepseek-ai/dsh-goal',
      '@deepseek-ai/dsh-home-paths',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-scope',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-session-data',
      '@deepseek-ai/dsh-session-projection',
      '@deepseek-ai/dsh-session-stats',
      '@deepseek-ai/dsh-session-store',
      '@deepseek-ai/dsh-session-title',
      '@deepseek-ai/dsh-settings',
      '@deepseek-ai/dsh-token-meter',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/dsh-typert-protocol',
      '@deepseek-ai/dsh-working-directory',
    ])
  })

  it('keeps the verified cordis family on the peer line and above its floor', () => {
    // A peer names the API floor and its caret line; devDependencies track the
    // latest verified release. A prerelease vendor version can sit above the
    // floor without satisfying the caret's prerelease rules, so the suite checks
    // the line and the floor, not semver inclusion.
    const numeric = (version: string): number[] =>
      version.replace(/^\^/u, '').split('-')[0]!.split('.').map(Number)
    // The verified floors are pinned as literal strings: they move only with
    // a deliberate re-verification, never as silent drift.
    expect(pkg.peerDependencies?.['@deepseek-ai/cordis']).toBe('^4.3.0')
    expect(pkg.peerDependencies?.['@deepseek-ai/schemastery']).toBe('^3.21.0')
    for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/schemastery']) {
      const peer = pkg.peerDependencies?.[name]
      const dev = pkg.devDependencies?.[name]
      expect(peer, `${name} must declare a peer range`).toMatch(/^\^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
      expect(dev, `${name} must pin one version`).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
      const [peerMajor, peerMinor, peerPatch] = numeric(peer!) as [number, number, number]
      const [devMajor, devMinor, devPatch] = numeric(dev!) as [number, number, number]
      const sameLine = peerMajor === 0 ? devMajor === 0 && devMinor === peerMinor : devMajor === peerMajor
      expect(sameLine, `${name} dev must stay on the peer's caret line`).toBe(true)
      const behind = devMajor - peerMajor || devMinor - peerMinor || devPatch - peerPatch
      expect(behind, `${name} dev must not precede the peer floor`).toBeGreaterThanOrEqual(0)
    }
  })
})
