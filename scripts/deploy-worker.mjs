// Deploy the worker: stamps BUILD from dist/build-id.json (minted by
// the client build — the same id the bundles bake, so /version parity
// holds across pages and server), then hands off to wrangler.
// Usage: node scripts/deploy-worker.mjs [page-host]
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const pageHost = process.argv[2] ?? 'party.anirudhmv.in'
let build = 'dev'
try {
  build = JSON.parse(readFileSync('dist/build-id.json', 'utf8')).id ?? 'dev'
} catch {
  console.error('[deploy-worker] no dist/build-id.json — run npm run build:clients first')
}

const args = [
  'wrangler',
  'deploy',
  '--var',
  `BUILD:${build}`,
  '--var',
  `PAGE_HOST:${pageHost}`,
]
console.log(`[deploy-worker] build ${build} → page host ${pageHost}`)
const res = spawnSync('npx', args, { stdio: 'inherit', shell: process.platform === 'win32' })
process.exit(res.status ?? 1)
