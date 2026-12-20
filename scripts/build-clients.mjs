// Bundles the two browser apps (TV host + phone controller) with esbuild,
// then emits CONTENT-HASHED artifacts: every JS bundle and every
// stylesheet the HTML links is written as <name>-<sha10>.<ext> and the
// HTML (from the templates in assets/) is regenerated pointing at the
// fresh hashes. A deploy swaps the HTML's references atomically, so a
// stale tab can never mix old HTML with new bundles or vice versa —
// and hashed artifacts are immutable-cached forever (the _headers file
// on the CF side, the express route on the droplet side).
// --watch keeps rebuilding while the dev server runs (plain names).
import { build, context } from 'esbuild'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { format } from 'node:util'

// ── build id ──
// Minted on the dev machine (git exists here, never on the droplet) and
// stamped into BOTH the client bundles (esbuild define) and the server
// (dist/build-id.json, served by GET /version). Clients compare their
// baked id against the server's — inequality means "this tab is stale,
// refresh". The timestamp suffix is mandatory even on clean builds: two
// back-to-back builds of the same SHA must never collide — for a
// deploy-detection feature, a MISSED deploy is the catastrophic failure,
// while a false positive costs one free reload of already-fresh bundles.
function computeBuildId() {
  try {
    const sha = execSync('git rev-parse --short=8 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    const dirty = execSync('git status --porcelain', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().length > 0 ? '-dirty' : ''
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13) // YYYYMMDDTHHMM UTC
    return `${sha}${dirty}-${stamp}`
  } catch {
    return `0.1.0-${Date.now()}`
  }
}

const buildId = process.argv.includes('--watch') ? 'dev' : computeBuildId()
const watch = process.argv.includes('--watch')

const common = {
  bundle: true,
  format: 'esm',
  target: 'es2020',
  sourcemap: true,
  logLevel: 'info',
  define: { __BUILD_ID__: JSON.stringify(buildId) },
}

const PLAIN_ENTRIES = [
  { entryPoints: ['src/client/host/main.ts'], outfile: 'public/host.js' },
  { entryPoints: ['src/client/controller/main.ts'], outfile: 'public/controller.js' },
  { entryPoints: ['src/client/sim/main.ts'], outfile: 'public/sim.js' },
]

const HASHED_JS = ['host', 'controller', 'sim']
const HASHED_CSS = ['host', 'controller', 'sim', 'deed']
// SEPARATE maps: the same bare name hashes differently per extension —
// a shared map made the CSS loop overwrite the JS hash, the HTML then
// referenced a nonexistent host-<csshash>.js, and the sweep deleted the
// real hashed bundles. Caught live on the droplet (404 on the bundle).
const jsHashes = {}
const cssHashes = {}

const sha10 = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 10)

function emitHtml(names) {
  const templates = [
    ['assets/host.html', 'public/host.html'],
    ['assets/controller.html', 'public/controller.html'],
    ['assets/sim.html', 'public/sim.html'],
    // §10: the game browser at the root — links the hashed HOST_CSS
    // (the .landing language lives there; no separate browser css)
    ['assets/browser.html', 'public/browser.html'],
  ]
  for (const [src, dst] of templates) {
    let html = readFileSync(src, 'utf8')
    for (const [k, v] of Object.entries(names)) html = html.replaceAll(`{{${k}}}`, v)
    writeFileSync(dst, html)
  }
}

function cleanupStaleArtifacts() {
  // hashed artifacts are build outputs; keep exactly the current set
  const keep = new Set()
  for (const name of HASHED_JS) keep.add(`${name}-${jsHashes[name]}.js`)
  for (const name of HASHED_CSS) keep.add(`${name}-${cssHashes[name]}.css`)
  for (const f of readdirSync('public')) {
    // the sweeper must know every hashed family — a missed name deletes
    // the freshly hashed file on the NEXT build (the shared-map failure
    // mode, recorded in 7ff7b10)
    const m = /^(host|controller|sim|deed|browser)-[0-9a-f]{10}\.(js|css)$/.exec(f)
    if (m && !keep.has(f)) rmSync(`public/${f}`)
  }
}

// The server side of the id: read per-request by GET /version so a
// swapped-without-restart deploy still flips instantly. Written even in
// watch mode ('dev') so the dev server and watch bundles agree — no
// banner noise while developing.
mkdirSync('dist', { recursive: true })
writeFileSync('dist/build-id.json', JSON.stringify({ id: buildId }, null, 2) + '\n')

if (watch) {
  // dev flow: esbuild keeps writing the PLAIN bundle names; the HTML
  // points at them (no hashing — reload-on-save stays one step)
  const ctxs = await Promise.all(PLAIN_ENTRIES.map((e) => context({ ...common, ...e })))
  await Promise.all(ctxs.map((c) => c.watch()))
  emitHtml({
    HOST_JS: '/host.js',
    CONTROLLER_JS: '/controller.js',
    SIM_JS: '/sim.js',
    HOST_CSS: '/host.css',
    CONTROLLER_CSS: '/controller.css',
    SIM_CSS: '/sim.css',
    DEED_CSS: '/deed.css',
  })
  console.log(format('[clients] watching for changes... build id %s', buildId))
} else {
  // ship flow: build plain, re-emit every artifact under its CONTENT
  // hash (unchanged files keep their names — the immutable cache
  // survives deploys), regenerate the HTML against the fresh names,
  // then sweep stale hashed artifacts.
  await Promise.all(PLAIN_ENTRIES.map((e) => build({ ...common, ...e })))
  for (const name of HASHED_JS) {
    const buf = readFileSync(`public/${name}.js`)
    jsHashes[name] = sha10(buf)
    writeFileSync(`public/${name}-${jsHashes[name]}.js`, buf)
    writeFileSync(`public/${name}-${jsHashes[name]}.js.map`, readFileSync(`public/${name}.js.map`))
    rmSync(`public/${name}.js`)
    rmSync(`public/${name}.js.map`)
  }
  for (const name of HASHED_CSS) {
    cssHashes[name] = sha10(readFileSync(`public/${name}.css`))
    copyFileSync(`public/${name}.css`, `public/${name}-${cssHashes[name]}.css`)
  }
  emitHtml({
    HOST_JS: `/host-${jsHashes.host}.js`,
    CONTROLLER_JS: `/controller-${jsHashes.controller}.js`,
    SIM_JS: `/sim-${jsHashes.sim}.js`,
    HOST_CSS: `/host-${cssHashes.host}.css`,
    CONTROLLER_CSS: `/controller-${cssHashes.controller}.css`,
    SIM_CSS: `/sim-${cssHashes.sim}.css`,
    DEED_CSS: `/deed-${cssHashes.deed}.css`,
  })
  cleanupStaleArtifacts()
  console.log(
    format('[clients] built host-%s.js + controller-%s.js (css %s), build id %s', jsHashes.host, jsHashes.controller, cssHashes.host, buildId),
  )
}
