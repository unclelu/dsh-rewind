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

/** All specifiers imported by the prebuilt host entry (`from`, side-effect and dynamic `import()`, either quote style). */
async function hostImports(): Promise<string[]> {
  const body = await readFile(join(root, pkg.main!), 'utf8')
  const specifiers: string[] = []
  for (const match of body.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)["']([^"']+)["']/g)) specifiers.push(match[1]!)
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

  it('lists every build script in the architecture layout', async () => {
    const architecture = await readFile(join(root, 'docs/architecture.md'), 'utf8')
    // Only the layout block lists scripts (one per line, `scripts/<name>.mjs`);
    // a shared-prefix line (`scripts/a.mjs / b.mjs`) names the rest bare.
    const listed = [...new Set(architecture.split('\n')
      .filter(line => line.startsWith('scripts/'))
      .flatMap(line => [...line.matchAll(/([\w.-]+\.mjs)/gu)].map(match => match[1]!)))].sort()
    const actual = (await readdir(join(root, 'scripts'))).filter(file => file.endsWith('.mjs')).sort()
    expect(listed).toEqual(actual)
  })

  it('indexes every living doc in docs/README.md', async () => {
    const index = await readFile(join(root, 'docs/README.md'), 'utf8')
    const walk = async (dir: string, prefix: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true })
      const files: string[] = []
      for (const entry of entries) {
        const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) files.push(...await walk(join(dir, entry.name), rel))
        else if (entry.name.endsWith('.md')) files.push(rel)
      }
      return files
    }
    const docs = await walk(join(root, 'docs'), '')
    // docs/superpowers/ holds point-in-time plan archives, not living docs.
    for (const file of docs.filter(file => file !== 'README.md' && !file.startsWith('superpowers/'))) {
      expect(index, `docs/README.md must index ${file}`).toContain(file)
    }
  })

  it('declares the adapted DSH range on the peer tuple', () => {
    // release.md: since DSH 0.2.1-alpha.4 `engines.dsh` is the sole admission
    // criterion, so it declares the whole range — the floor on the peer tuple
    // plus that tuple's next caret line as an exclusive bound. Comparisons
    // are prerelease-aware (an alpha pin under an rc floor is drift even when
    // the numeric tuple matches), and both sides are read from the manifest,
    // so the assertion survives a DSH line change without an edit.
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
    // The devDependencies are the verification record: every dsh package pins
    // one exact version, all pins name a single baseline, and that baseline
    // stays inside the declared range. The baseline may advance past the
    // floor — the floor remains the admission bound while verification moves
    // to the newest adapted line — but never below it or up to the ceiling.
    const compareVersion = (a: string, b: string): number => {
      const parse = (version: string): { tuple: number[]; prerelease: string[] } => {
        const dash = version.indexOf('-')
        const tuple = (dash === -1 ? version : version.slice(0, dash)).split('.').map(Number)
        const prerelease = dash === -1 ? [] : version.slice(dash + 1).split('.')
        return { tuple, prerelease }
      }
      const left = parse(a)
      const right = parse(b)
      for (let i = 0; i < Math.max(left.tuple.length, right.tuple.length); i++) {
        const diff = (left.tuple[i] ?? 0) - (right.tuple[i] ?? 0)
        if (diff !== 0) return diff
      }
      if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
      if (left.prerelease.length === 0) return 1
      if (right.prerelease.length === 0) return -1
      for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
        const x = left.prerelease[i]
        const y = right.prerelease[i]
        if (x === undefined) return -1
        if (y === undefined) return 1
        const xNumeric = /^\d+$/u.test(x)
        const yNumeric = /^\d+$/u.test(y)
        if (xNumeric && yNumeric) {
          if (Number(x) !== Number(y)) return Number(x) - Number(y)
        } else if (xNumeric !== yNumeric) {
          return xNumeric ? -1 : 1
        } else if (x !== y) {
          return x < y ? -1 : 1
        }
      }
      return 0
    }
    const pins = new Set<string>()
    for (const [name, specifier] of Object.entries(pkg.devDependencies ?? {})) {
      if (!name.startsWith('@deepseek-ai/dsh-')) continue
      expect(specifier, `${name} must pin one exact version`).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u)
      pins.add(specifier)
      expect(compareVersion(specifier, floor), `${name} pin ${specifier} must not precede the declared floor ${floor}`).toBeGreaterThanOrEqual(0)
      expect(compareVersion(specifier, ceiling), `${name} pin ${specifier} must stay below the declared ceiling ${ceiling}`).toBeLessThan(0)
    }
    expect(pins.size, 'every dsh devDependency must pin the one verification baseline').toBe(1)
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
    // the one verification baseline inside the declared range (asserted in
    // the peer-tuple test above).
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

describe('dependency declaration reconciliation (T9)', () => {
  // package.json declarations must reconcile with the real import surface of
  // src/scripts/tests. Every difference must be an allowlist entry carrying a
  // reason, and equality (not subset) is asserted so a stale allowlist entry
  // fails too. Resolutions: docs/audit/remediation-design-2027-01-01.md (T9).
  const walkFiles = async (dir: string): Promise<string[]> => {
    const entries = await readdir(join(root, dir), { withFileTypes: true })
    const nested = await Promise.all(entries.map(async entry => {
      const path = `${dir}/${entry.name}`
      return entry.isDirectory() ? walkFiles(path) : [path]
    }))
    return nested.flat()
  }
  const packageNameOf = (specifier: string): string | undefined => {
    if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return undefined
    // Prose fragments captured from comments/strings are not specifiers.
    if (/\s/u.test(specifier)) return undefined
    const parts = specifier.split('/')
    return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  }
  const importedPackages = async (area: string): Promise<Set<string>> => {
    const files = (await walkFiles(area)).filter(file => /\.(?:ts|tsx|mjs)$/u.test(file))
    const packages = new Set<string>()
    for (const file of files) {
      const body = await readFile(join(root, file), 'utf8')
      for (const match of body.matchAll(/(?:from\s+|import\s+|import\()\s*['"]([^'"]+)['"]/gu)) {
        const name = packageNameOf(match[1]!)
        if (name !== undefined) packages.add(name)
      }
    }
    return packages
  }
  let surfacePromise: Promise<{ src: Set<string>; all: Set<string> }> | undefined
  const surface = (): Promise<{ src: Set<string>; all: Set<string> }> =>
    surfacePromise ??= (async () => {
      const src = await importedPackages('src')
      const all = new Set(src)
      for (const area of ['scripts', 'tests']) {
        for (const name of await importedPackages(area)) all.add(name)
      }
      return { src, all }
    })()

  // Src imports outside the peer face: build-time externalization or
  // bundling (scripts/build.mjs), with the devDep pinning the build surface.
  const EXTERNALIZED_SRC_IMPORTS: Record<string, string> = {
    '@deepseek-ai/dsh-agent': 'host bundle externalizes @deepseek-ai/* (build.mjs); devDep pins the type/build surface',
    '@deepseek-ai/dsh-api-session-controller': 'host bundle externalizes @deepseek-ai/* (build.mjs); devDep pins the type/build surface',
    '@deepseek-ai/dsh-client-ui-session': 'client bundle inlines it via devDependencies at build time (not in the client external list)',
    react: 'client bundle externalizes react; the host page provides it',
    'react-dom': 'client bundle externalizes react-dom; the host page provides it',
  }
  const UNUSED_PEERS: Record<string, string> = {
    '@deepseek-ai/dsh-client-connection': 'peer tuple mirrors the engines.dsh admission range for hosts predating engines.dsh support; kept pending host-baseline confirmation',
  }
  const ALPHA_TYPE_PIN = 'alpha-line type-surface pin: imported @deepseek-ai declarations reference the 0.4.1-alpha tuple, so typecheck must resolve it'
  const UNUSED_DEVDEPS: Record<string, string> = {
    '@deepseek-ai/dsh-attachment': ALPHA_TYPE_PIN,
    '@deepseek-ai/dsh-client-commands': ALPHA_TYPE_PIN,
    '@deepseek-ai/dsh-client-connection': ALPHA_TYPE_PIN,
    '@deepseek-ai/dsh-client-store': ALPHA_TYPE_PIN,
    '@deepseek-ai/dsh-error': ALPHA_TYPE_PIN,
    '@deepseek-ai/dsh-scope': ALPHA_TYPE_PIN,
    '@deepseek-ai/dsh-typert-protocol': ALPHA_TYPE_PIN,
    '@types/node': 'typecheck toolchain (node builtin types via tsconfig)',
    '@types/react': 'typecheck toolchain (react/JSX types)',
    '@types/react-dom': 'typecheck toolchain (react-dom types)',
    typescript: 'typecheck/build toolchain binary (tsc in npm scripts)',
    jsdom: 'vitest jsdom environment for the client DOM suites (docblock annotation in test headers)',
    '@vitest/coverage-v8': 'test:coverage script provider (vitest --coverage baseline, T11-3)',
  }
  const peers = new Set(Object.keys(pkg.peerDependencies ?? {}))
  const devs = new Set(Object.keys(pkg.devDependencies ?? {}))

  it('declares every imported package', async () => {
    const { all } = await surface()
    const declared = new Set([...peers, ...devs])
    expect([...all].filter(name => !declared.has(name)).sort()).toEqual([])
  })

  it('externalizes exactly the allowlisted src imports', async () => {
    const { src } = await surface()
    expect([...src].filter(name => !peers.has(name)).sort())
      .toEqual(Object.keys(EXTERNALIZED_SRC_IMPORTS).sort())
  })

  it('keeps unused declarations exactly allowlisted, with reasons', async () => {
    const { all } = await surface()
    expect([...peers].filter(name => !all.has(name)).sort())
      .toEqual(Object.keys(UNUSED_PEERS).sort())
    expect([...devs].filter(name => !all.has(name)).sort())
      .toEqual(Object.keys(UNUSED_DEVDEPS).sort())
    for (const table of [EXTERNALIZED_SRC_IMPORTS, UNUSED_PEERS, UNUSED_DEVDEPS]) {
      for (const reason of Object.values(table)) expect(reason.trim().length).toBeGreaterThan(0)
    }
  })

  it('keeps screenshots.json repo-facing and complete', async () => {
    // Resolution (T9/D5): the marketplace reads the GitHub repository, so the
    // list stays out of the npm tarball; the list itself must cover the dir.
    expect(pkg.files).not.toContain('screenshots.json')
    const listed = JSON.parse(await readFile(join(root, 'screenshots.json'), 'utf8')) as string[]
    for (const rel of listed) await exists(join(root, rel))
    expect([...listed].sort()).toEqual((await walkFiles('assets/screenshots')).sort())
  })
})
