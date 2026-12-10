// Ladder runner for the CPU probe (see probe.js header for the full how-to).
// Measures wall time per request at increasing iteration counts until
// invocations start failing (error 1102 / exceededCpu), then reports the
// ms-per-iteration slope and the kill boundary for the Worker and the DO.
//
// node scripts/cf-cpu-probe/run-probe.mjs [base-url]
// default base-url: https://monopoly-cpu-probe.anirudhmv21.workers.dev

const BASE = process.argv[2] ?? 'https://monopoly-cpu-probe.anirudhmv21.workers.dev'
const LADDER = [10_000, 50_000, 100_000, 250_000, 500_000, 1_000_000, 2_000_000, 4_000_000, 8_000_000, 16_000_000, 32_000_000, 64_000_000]
const TRIES = 2

async function hit(path, iters) {
  const t0 = performance.now()
  try {
    const r = await fetch(`${BASE}${path}?iters=${iters}`, { cache: 'no-store' })
    const body = await r.json().catch(() => null)
    return { ok: r.ok && body?.ok === true, ms: performance.now() - t0, status: r.status }
  } catch (e) {
    return { ok: false, ms: performance.now() - t0, status: 0, err: String(e).slice(0, 80) }
  }
}

const report = { worker: [], do: [] }
for (const [label, path, bucket] of [['worker', '/direct', report.worker], ['do', '/', report.do]]) {
  for (const iters of LADDER) {
    const tries = []
    for (let t = 0; t < TRIES; t++) tries.push(await hit(path, iters))
    const ok = tries.every((x) => x.ok)
    const ms = Math.min(...tries.map((x) => x.ms))
    bucket.push({ iters, ok, ms, statuses: tries.map((x) => x.status) })
    console.log(`${label.padEnd(6)} ${String(iters).padStart(9)} iters  ${ok ? 'ok ' : 'FAIL'}  min ${ms.toFixed(1).padStart(7)} ms  [${tries.map((x) => x.status).join(',')}]`)
    if (!ok) break // past the kill boundary — no point climbing further
  }
}

function slopeMsPerMillion(bucket) {
  // fit on the last few passing points (JIT warms up on the first)
  const pass = bucket.filter((x) => x.ok && x.iters >= 250_000)
  if (pass.length < 2) return null
  const a = pass[pass.length - 2]
  const b = pass[pass.length - 1]
  return ((b.ms - a.ms) / (b.iters - a.iters)) * 1_000_000
}

for (const [label, bucket] of [['worker', report.worker], ['do', report.do]]) {
  const lastOk = [...bucket].reverse().find((x) => x.ok)
  const firstFail = bucket.find((x) => !x.ok)
  const slope = slopeMsPerMillion(bucket)
  console.log('')
  console.log(`${label}: last passing ${lastOk ? `${lastOk.iters} iters @ ${lastOk.ms.toFixed(1)} ms` : 'none'}; first failure ${firstFail ? `${firstFail.iters} iters` : 'none (raise the ladder)'}; slope ${slope != null ? `${slope.toFixed(2)} ms / 1M iters` : '?'}`)
  if (lastOk && slope != null) {
    console.log(`${label}: estimated CPU budget ≈ ${((lastOk.iters / 1_000_000) * slope).toFixed(1)} ms (lower bound: the next rung failed)`)
  }
}
console.log('')
console.log('Phase 3 gate: the DO budget must be >= 6.5 ms (2x the engine p99 of 3.26 ms).')
