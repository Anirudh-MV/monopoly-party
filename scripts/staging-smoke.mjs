// Staging smoke: drives a real game through the deployed worker over
// the public endpoint — the DO's first end-to-end proof. Covers:
// /version parity, POST /api/rooms (mint+init), TV hostJoin, phone
// joins, game start, real actions, rejoin-after-drop, the unknown-code
// minimal path (4404), and the cross-DO reset handoff (room:moved /
// room:closed, ack with the fresh code).
import { WebSocket } from 'ws'

const BASE = process.argv[2] ?? 'https://monopoly-party.anirudhmv21.workers.dev'
let ok = true
const done = (label, good, extra = '') => {
  console.log(`${good ? 'STAGE OK ' : 'STAGE FAIL'} ${label}${extra ? ` (${extra})` : ''}`)
  if (!good) ok = false
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// The boot config: where production clients dial (the dedicated WS host
// when advertised; same-origin otherwise) — the smoke drives the REAL
// client flow.
const cfg = await fetch(`${BASE}/api/config`).then((r) => r.json()).catch(() => ({}))
const WS = cfg.wsHost ? `wss://${cfg.wsHost}` : BASE.replace(/^http/, 'ws')
done('/api/config answers', cfg != null && 'turnstileSitekey' in cfg, `ws ${cfg.wsHost ?? '(same-origin)'}`)

// A minimal Link-shaped client over raw ws (the repo's Link needs TS
// imports; this driver stays dependency-light).
function dial(code, events = {}) {
  const ws = new WebSocket(`${WS}/ws/${code}?p=1`)
  const pending = new Map()
  const queue = []
  let open = false
  let seq = 0
  const sock = {
    closed: null,
    on: (ev, cb) => {
      ;(events[ev] ??= []).push(cb)
    },
    emit: (ev, data, ack) => {
      const id = ++seq
      if (ack) pending.set(id, ack)
      const frame = JSON.stringify({ t: 'req', id, ev, data: data ?? {} })
      if (open) ws.send(frame)
      else queue.push(frame)
    },
    close: () => ws.close(),
  }
  const fire = (ev, d) => (events[ev] ?? []).forEach((cb) => cb(d))
  ws.on('open', () => {
    open = true
    while (queue.length) ws.send(queue.shift())
  })
  ws.on('message', (m) => {
    const text = String(m)
    if (text === 'pong') return
    const f = JSON.parse(text)
    if (f.t === 'ack') {
      const ack = pending.get(f.id)
      pending.delete(f.id)
      ack?.(f.res)
    } else fire(f.ev, f.data)
  })
  ws.on('close', (c, r) => {
    sock.closed = c
    for (const a of pending.values()) a({ ok: false, error: 'closed' })
    pending.clear()
    fire('disconnect', { code: c, reason: String(r) })
  })
  sock.ws = ws
  return sock
}
const ask = (sock, ev, data) => new Promise((res) => sock.emit(ev, data, res))

// 1. version parity + the pages the smoke never fetched the day the
//    asset path 500'd — every deploy is page-checked from now on
{
  const v = await fetch(`${BASE}/version`).then((r) => r.json())
  done('/version serves a build id', typeof v.id === 'string' && v.id.length > 3, v.id)
  for (const [path, needle] of [
    ['/', 'PICK A GAME'],
    // the TV page's own title (the browser's uppercase MONOPOLY PARTY card
    // does not live here; and the title's dash is an EM DASH that the
    // Windows console renders as a hyphen - avoid the glyph entirely)
    ['/monopoly', 'Monopoly Party'],
    ['/monopoly/join', '/controller-'],
  ]) {
    const page = await fetch(`${BASE}${path}`).catch(() => null)
    const html = page ? await page.text().catch(() => '') : ''
    done(`${path} serves its page`, page != null && page.status === 200 && html.includes(needle), page ? `status ${page.status}` : 'no response')
    if (path === '/monopoly/join') {
      // the page's bundle REFERENCE must resolve — a dangling hash name is
      // exactly the failure the droplet caught (the build's shared-hash bug)
      const ref = (html.match(/\/controller-[0-9a-f]{10}\.js/) || [])[0]
      if (ref) {
        const bundle = await fetch(`${BASE}${ref}`).catch(() => null)
        done(`${path}'s bundle reference resolves (${ref})`, bundle != null && bundle.status === 200)
      }
    }
  }
  // The entry rewrite preserves the QUERY (the live regression the side
  // channel caught: /join?code= and /monopoly?room= landed empty — the
  // QR join links and the TV mirror bookmarks depend on it). The asset
  // serves at the original URL, so the query must survive to the HTML.
  {
    const page = await fetch(`${BASE}/monopoly/join?code=ABCD`).catch(() => null)
    done('the /monopoly/join rewrite preserves the query', page != null && page.status === 200 && page.url.includes('code=ABCD'))
  }
  // The agnostic join 302: query preserved, no-store, lands on the tenant
  {
    const res = await fetch(`${BASE}/join?code=ABCD`, { redirect: 'manual' }).catch(() => null)
    done(
      'the agnostic join 302 preserves the query',
      res != null && res.status === 302 && (res.headers.get('location') ?? '').startsWith('/monopoly/join?') && (res.headers.get('cache-control') ?? '') === 'no-store',
      res ? `${res.status} → ${res.headers.get('location')}` : 'no response',
    )
  }
  // The stale TV bookmark rescue 302
  {
    const res = await fetch(`${BASE}/?room=ABCD`, { redirect: 'manual' }).catch(() => null)
    done(
      'the /?room= bookmark rescue 302 preserves the query',
      res != null && res.status === 302 && (res.headers.get('location') ?? '') === '/monopoly?room=ABCD',
      res ? `${res.status} → ${res.headers.get('location')}` : 'no response',
    )
  }
}

// 2. create the room (mint + init)
const created = await fetch(`${BASE}/api/rooms`, { method: 'POST', body: '{}' }).then((r) => r.json())
done('POST /api/rooms mints a room', created.ok === true && CODE(created.code) && typeof created.hostToken === 'string', created.code)
function CODE(c) {
  return typeof c === 'string' && /^[A-Z]{4,5}$/.test(c)
}

// 3. the TV claims it
const tv = dial(created.code)
let lobby = null
tv.on('lobby', (l) => {
  lobby = l
})
let tvView = null
tv.on('view', (v) => {
  tvView = v
})
const hj = await ask(tv, 'room:hostJoin', { code: created.code, hostToken: created.hostToken })
done('TV hostJoin acks', hj.ok === true, hj.code ?? hj.error)

// 4. two phones join
const p1 = dial(created.code)
const p2 = dial(created.code)
const j1 = await ask(p1, 'room:join', { code: created.code, name: 'Ana', piece: 'A' })
const j2 = await ask(p2, 'room:join', { code: created.code, name: 'Bo', piece: 'B' })
done('both phones joined', j1.ok && j2.ok, `${j1.ok}/${j2.ok}`)

// tag the phones with their seats + subscribe to their views (the
// action loop reads actor.myView.allowed)
for (const [p, j] of [
  [p1, j1],
  [p2, j2],
]) {
  p.myId = j.playerId
  p.on('view', (v) => {
    p.myView = v
  })
}

// 5. start + play a few real turns
const started = await ask(tv, 'game:start')
done('game started', started.ok === true, started.error)
await sleep(500)
let moves = 0
for (let i = 0; i < 24; i++) {
  const view = tvView
  if (!view || view.phase === 'GAME_OVER') {
    console.log(`  [loop ${i}] view=${view ? view.phase : 'null'}`)
    break
  }
  // find the current player's connection and an allowed action
  const cur = view.currentPlayerId
  const actor = [p1, p2].find((p) => p.myId === cur)
  if (!actor) {
    console.log(`  [loop ${i}] no actor for ${cur} (p1=${p1.myId} p2=${p2.myId})`)
    break
  }
  // payload-free actions only; complex ones (trades, building) need
  // structured payloads the driver doesn't assemble
  const SIMPLE = ['roll', 'drawCard', 'buy', 'declineBuy', 'payTax', 'payDebt', 'endTurn', 'passBid', 'goToJail']
  const first = actor.myView?.allowed?.find((a) => SIMPLE.includes(a))
  if (!first) {
    // no simple move right now (a trade decision etc.) — pass this beat
    await sleep(150)
    continue
  }
  const action = first === 'payTax' ? { type: 'payTax', choice: 'flat' } : { type: first }
  const res = await ask(actor, 'game:action', action)
  if (res.ok) moves++
  else console.log(`  [loop ${i}] action ${first} rejected: ${res.error}`)
  await sleep(150)
}
done('real actions committed through the DO', moves >= 3, `${moves} moves`)

// 6. rejoin after a drop
const p1token = j1.token
p1.close()
await sleep(300)
const back = dial(created.code)
let backView = null
back.on('view', (v) => {
  backView = v
})
const rj = await ask(back, 'room:rejoin', { token: p1token })
done('rejoin restores the seat', rj.ok === true && rj.playerId === j1.playerId, rj.playerId ?? rj.error)

// 7. the unknown-code minimal path: a never-minted code closes 4404
{
  const junk = dial('QQQQQ')
  const closed = await new Promise((res) => {
    junk.on('disconnect', (d) => res(d.code))
    setTimeout(() => res('timeout'), 5000)
  })
  done('unknown code closes 4404, zero writes', closed === 4404, String(closed))
}

// 8. the cross-DO reset handoff — on a fresh LOBBY (the started game
// above must refuse, matching the Node guard): a watcher sees
// room:moved, phones see room:closed with the new code, the ack carries
// the fresh host token
{
  const fresh = await fetch(`${BASE}/api/rooms`, { method: 'POST', body: '{}' }).then((r) => r.json())
  const tv2 = dial(fresh.code)
  await ask(tv2, 'room:hostJoin', { code: fresh.code, hostToken: fresh.hostToken })
  const watcher = dial(fresh.code)
  await ask(watcher, 'room:watch', { code: fresh.code })
  const phone = dial(fresh.code)
  await ask(phone, 'room:join', { code: fresh.code, name: 'Cy', piece: 'C' })
  const movedP = new Promise((res) => watcher.on('room:moved', res))
  const closedP = new Promise((res) => phone.on('room:closed', res))
  const reset = await ask(tv2, 'room:reset')
  done('reset hands off to a fresh DO', reset.ok === true && CODE(reset.code) && reset.code !== fresh.code, reset.code ?? reset.error)
  const moved = await Promise.race([movedP, sleep(4000).then(() => null)])
  const closedEvent = await Promise.race([closedP, sleep(4000).then(() => null)])
  done('the watcher got room:moved', moved != null && moved.code === reset.code && typeof moved.hostToken === 'string')
  done('the phone got room:closed with the new code', closedEvent != null && closedEvent.code === reset.code)
}

console.log(ok ? '\nSTAGING SMOKE PASSED ✅' : '\nSTAGING SMOKE FAILED ❌')
process.exit(ok ? 0 : 1)
