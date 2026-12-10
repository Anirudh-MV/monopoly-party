// ── CPU budget probe (spec §8, Phase 0) ──
// Deploys a throwaway Worker + SQLite Durable Object that burn a
// parameterized number of loop iterations, then ladders the iteration
// count to find the empirical Free-plan CPU kill boundary — for both a
// plain Worker invocation (/direct) and a Durable Object invocation (/).
//
// Setup (once, interactive, browser):   npx wrangler login
// Deploy:                               npx wrangler deploy -c scripts/cf-cpu-probe/wrangler.jsonc
// Measure:                              node scripts/cf-cpu-probe/run-probe.mjs
// Clean up:                              npx wrangler delete --name monopoly-cpu-probe
//
// Gate for Phase 3: the DO boundary in ms must be >= 2x the engine's
// measured p99 per-action cost (3.26 ms local), i.e. >= 6.5 ms.

import { DurableObject } from 'cloudflare:workers'

export class ProbeDO extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url)
    const iters = clampIters(url.searchParams.get('iters'))
    let x = burn(iters)
    return Response.json({ ok: true, where: 'do', iters, x })
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname === '/direct') {
      const iters = clampIters(url.searchParams.get('iters'))
      return Response.json({ ok: true, where: 'worker', iters, x: burn(iters) })
    }
    return env.PROBE.get(env.PROBE.idFromName('p1')).fetch(req)
  },
}

function clampIters(raw) {
  const n = Math.floor(Number(raw ?? '0'))
  return Number.isFinite(n) ? Math.max(0, Math.min(500_000_000, n)) : 0
}

// Math.imul chain — not optimizable away; the x===42 reset keeps the
// loop side-effectful from V8's viewpoint.
function burn(iters) {
  let x = 0
  for (let i = 0; i < iters; i++) {
    x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff
    if (x === 42) x = 0
  }
  return x
}
