// ── Phase 4 soak: the deploy-mid-game gate ──
// Plays a full 8-seat bot game against the LIVE staging worker, deploys
// a new worker version MID-GAME, and asserts the council's bar: every
// seat (phones AND the TV) drops, auto-rejoins with its token, the
// state survives (the turn never went backwards), and the game keeps
// moving. Run: node scripts/soak-staging.mjs
import { spawn } from 'node:child_process'
import { WebSocket } from 'ws'

const BASE = process.argv[2] ?? 'https://monopoly-party.anirudhmv21.workers.dev'
const WS = BASE.replace(/^http/, 'ws')
const SEATS = Number(process.argv[3] ?? 8)

let ok = true
const done = (label, good, extra = '') => {
  console.log(`${good ? 'SOAK OK ' : 'SOAK FAIL'} ${label}${extra ? ` (${extra})` : ''}`)
  if (!good) ok = false
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SIMPLE = ['roll', 'drawCard', 'buy', 'declineBuy', 'payTax', 'payDebt', 'endTurn', 'passBid', 'goToJail']

// A reconnecting soak client: dial → auth (hostJoin or join/rejoin),
// auto re-dial + re-attach on any drop, view tracking.
class SoakClient {
  constructor(name, isTv = false) {
    this.name = name
    this.isTv = isTv
    this.token = null
    this.hostToken = null
    this.code = null
    this.playerId = null
    this.view = null
    this.tvView = null
    this.connected = false
    this.dropCount = 0
    this.rejoined = false
    this.ws = null
    this.seq = 0
    this.pending = new Map()
  }

  dial() {
    this.opened = new Promise((resolve) => {
      this.openResolve = resolve
    })
    const ws = new WebSocket(`${WS}/ws/${this.code}?p=1`)
    this.ws = ws
    ws.on('open', () => {
      this.connected = true
      this.openResolve?.()
      this.onOpen()
    })
    ws.on('message', (m) => {
      const text = String(m)
      if (text === 'pong') return
      const f = JSON.parse(text)
      if (f.t === 'ack') {
        const cb = this.pending.get(f.id)
        this.pending.delete(f.id)
        cb?.(f.res)
      } else if (f.ev === 'view') {
        this.view = f.data
        this.tvView = f.data
      } else if (f.ev === 'lobby') {
        this.lobby = f.data
      }
    })
    ws.on('close', () => {
      if (!this.connected) return
      this.connected = false
      this.dropCount++
      this.pending.forEach((cb) => cb({ ok: false, error: 'dropped' }))
      this.pending.clear()
      this.redial()
    })
    ws.on('error', () => {})
  }

  async redial() {
    for (let i = 0; i < 90; i++) {
      await sleep(1000 + Math.min(i * 200, 5000))
      try {
        this.dial()
        return
      } catch {
        /* keep trying */
      }
    }
  }

  onOpen() {
    // (re)attach the seat: the token knows the seat on both hosts
    if (this.isTv) {
      this.ask('room:hostJoin', { code: this.code, hostToken: this.hostToken }).then((res) => {
        if (res.ok) this.rejoined = true
      })
    } else if (this.token) {
      this.ask('room:rejoin', { token: this.token }).then((res) => {
        if (res.ok) this.rejoined = true
      })
    }
  }

  ask(ev, data) {
    return new Promise((resolve) => {
      if (!this.connected) return resolve({ ok: false, error: 'down' })
      const id = ++this.seq
      this.pending.set(id, resolve)
      this.ws.send(JSON.stringify({ t: 'req', id, ev, data }))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          resolve({ ok: false, error: 'timeout' })
        }
      }, 8000)
    })
  }

  playSimple() {
    const v = this.view
    if (!v || !this.connected || !this.playerId) return false
    if (v.phase === 'GAME_OVER') return false
    const allowed = (v.allowed ?? []).filter((a) => SIMPLE.includes(a))
    if (allowed.length === 0) return false
    const act = allowed[0] === 'payTax' ? { type: 'payTax', choice: 'flat' } : { type: allowed[0] }
    this.ask('game:action', act).then((res) => {
      if (res.ok) this.moves = (this.moves ?? 0) + 1
    })
    return true
  }
}

async function main() {
  // ── mint + fill the table ──
  const created = await fetch(`${BASE}/api/rooms`, { method: 'POST', body: '{}' }).then((r) => r.json())
  done('room minted', created.ok === true, created.code)
  const code = created.code

  const tv = new SoakClient('TV', true)
  tv.code = code
  tv.hostToken = created.hostToken
  tv.dial()
  await sleep(1000)

  const names = ['Ana', 'Bo', 'Cy', 'Dee', 'Eli', 'Fay', 'Gus', 'Hana', 'Ivo', 'Juno']
  const phones = []
  for (let i = 0; i < SEATS - 1; i++) {
    const p = new SoakClient(names[i])
    p.code = code
    p.dial()
    await p.opened
    const res = await p.ask('room:join', { code, name: names[i], piece: String.fromCharCode(65 + i) })
    if (res.ok) {
      p.token = res.token
      p.playerId = res.playerId
      phones.push(p)
    }
  }
  done(`seats joined`, phones.length === SEATS - 1, `${phones.length}/${SEATS - 1}`)

  const start = await tv.ask('game:start')
  done('game started', start.ok === true, start.error ?? '')

  // ── play some moves ──
  const playFor = async (ms) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      for (const p of phones) if (Math.random() < 0.6) p.playSimple()
      await sleep(700)
    }
  }
  await playFor(20_000)
  const movesBefore = phones.reduce((n, p) => n + (p.moves ?? 0), 0)
  done(`pre-deploy play`, movesBefore > 0, `${movesBefore} moves`)
  const turnBefore = phones[0]?.view?.turn ?? 0

  // ── THE DEPLOY, mid-game (via the deploy script so the exit status
  // and BUILD stamping behave exactly like a real deploy) ──
  console.log('SOAK     --- deploying a new worker version mid-game ---')
  const tDeploy = Date.now()
  const dep = spawn('node', ['scripts/deploy-worker.mjs', 'monopoly-party.anirudhmv21.workers.dev'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    shell: process.platform === 'win32',
  })
  await new Promise((r) => dep.on('exit', r))
  done('deploy finished', dep.status === 0, `${Math.round((Date.now() - tDeploy) / 1000)}s`)

  // ── wait for every client to drop + come back with its seat ──
  const all = [tv, ...phones]
  const t0 = Date.now()
  while (Date.now() - t0 < 120_000) {
    const dropped = all.filter((c) => c.dropCount > 0).length
    const back = all.filter((c) => c.connected && c.rejoined).length
    if (dropped === all.length && back === all.length) break
    await sleep(1000)
  }
  const dropped = all.filter((c) => c.dropCount > 0).length
  const back = all.filter((c) => c.connected && c.rejoined).length
  done('every socket dropped in the deploy', dropped === all.length, `${dropped}/${all.length}`)
  done('every seat rejoined (phones AND the TV)', back === all.length, `${back}/${all.length} in ${Math.round((Date.now() - t0) / 1000)}s`)

  const turnAfter = phones[0]?.view?.turn ?? 0
  done('state survived (the turn never went backwards)', turnAfter >= turnBefore, `${turnBefore} -> ${turnAfter}`)

  // ── the game keeps moving ──
  const before = phones.reduce((n, p) => n + (p.moves ?? 0), 0)
  await playFor(15_000)
  const after = phones.reduce((n, p) => n + (p.moves ?? 0), 0)
  done('the game kept moving after the deploy', after > before, `${after - before} more moves`)

  console.log(ok ? '\nSOAK PASSED ✅' : '\nSOAK FAILED ❌')
  process.exit(ok ? 0 : 1)
}

main().catch((e) => {
  console.error('SOAK error:', e)
  process.exit(1)
})
