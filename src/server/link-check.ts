// ── Link behavior checks ──
// The fake-socket sibling of clock-check.ts, pinning the transport
// semantics the Cloudflare adapter inherits from the Link shim (spec
// section 4.3): buffered pre-connect emits (socket.io parity — the
// suites and the app emit before the handshake completes), ack
// matching, close semantics, unbounded reconnect, and the 4426 -> pill
// path (the pill must fire directly off the close; no reconnect may
// follow). Run: npm run linkcheck

import { Link, type LinkSocket } from '../client/link.js'

let passed = 0
let failed = 0
function check(cond: boolean, label: string): void {
  if (cond) {
    passed++
    console.log(`  \u2713 ${label}`)
  } else {
    failed++
    console.error(`  \u2717 ${label}`)
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// A scriptable fake socket: the test drives opens/closes/messages.
class FakeSocket implements LinkSocket {
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: ((e: { code: number; reason?: string }) => void) | null = null
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.onclose?.({ code: 1000, reason: 'bye' })
  }
  // test helpers
  open(): void {
    this.onopen?.()
  }
  server(ev: string, data: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ t: 'ev', ev, data }) })
  }
  ack(id: number, res: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ t: 'ack', id, res }) })
  }
  closed(code: number, reason?: string): void {
    this.onclose?.({ code, reason })
  }
}

function rig(): { sockets: FakeSocket[]; link: Link; connect: () => FakeSocket } {
  const sockets: FakeSocket[] = []
  const connect = (): FakeSocket => {
    const s = new FakeSocket('ws://test/ws')
    sockets.push(s)
    return s
  }
  const link = new Link(() => 'ws://test/ws', { makeSocket: connect as unknown as (u: string) => LinkSocket, pingMs: 10_000 })
  return { sockets, link, connect }
}

// ── 1. Pre-connect emits buffer, then flush on open (socket.io parity) ──
{
  const { sockets, link } = rig()
  const acks: unknown[] = []
  link.emit('room:create', (r: unknown) => acks.push(r))
  link.emit('game:start', { turn: 1 }, (r: unknown) => acks.push(r))
  check(sockets.length === 1 && sockets[0].sent.length === 0, 'emits before open are buffered, not sent')
  check(acks.length === 0, 'pre-connect acks are not answered yet')
  sockets[0].open()
  check(sockets[0].sent.length === 2, 'the buffer flushed on connect')
  const first = JSON.parse(sockets[0].sent[0])
  const second = JSON.parse(sockets[0].sent[1])
  check(first.ev === 'room:create' && first.t === 'req', 'the buffered frame carries the event')
  check(second.ev === 'game:start' && second.data.turn === 1, 'the buffered payload survived')
  // acks route by frame id
  sockets[0].ack(first.id, { ok: true, code: 'AAAAA' })
  check((acks[0] as { ok: boolean; code: string }).code === 'AAAAA', 'acks route by frame id')
  // events route to subscribers
  let lobby: unknown = null
  link.on('lobby', (l: unknown) => {
    lobby = l
  })
  sockets[0].server('lobby', { code: 'AAAAA' })
  check((lobby as { code: string }).code === 'AAAAA', 'server events fire subscribers')
  // the keepalive rides the open socket
  sockets[0].sent.length = 0
  await sleep(10_300)
  check(sockets[0].sent.includes('ping'), 'the keepalive ping rides the open socket')
}

// ── 2. A close fails pending acks and fires disconnect ──
{
  const { sockets, link } = rig()
  sockets[0].open()
  const acks: unknown[] = []
  link.emit('room:create', (r: unknown) => acks.push(r))
  let disconnected = 0
  link.on('disconnect', () => {
    disconnected++
  })
  sockets[0].closed(1006)
  check(acks.length === 1 && (acks[0] as { ok: boolean; error: string }).error === 'Connection lost', 'pending acks fail with Connection lost')
  check(disconnected === 1, 'the close fired disconnect')
  check(!link.connected, 'connected is false after the close')
}

// ── 3. Reconnect is unbounded: a fresh socket is attempted again and again ──
{
  let made = 0
  const link = new Link(() => 'ws://test/ws', {
    makeSocket: (() => {
      const s = new FakeSocket('ws://test/ws')
      made++
      return s
    }) as unknown as (u: string) => LinkSocket,
  })
  check(made === 1, 'the first attempt happened immediately')
  ;(link as unknown as { ws: FakeSocket }).ws.closed(1006)
  await sleep(1_600) // attempt 0 backoff: ~500ms * jitter
  check(made === 2, 'the first retry happened')
  ;(link as unknown as { ws: FakeSocket }).ws.closed(1006)
  await sleep(2_600) // attempt 1 backoff: ~1s * jitter
  check(made === 3, 'the second retry happened — the loop never gives up')
}

// ── 4. 4426: the update path fires directly and the loop stops ──
{
  const { sockets, link } = rig()
  sockets[0].open()
  let updated = 0
  link.on('update', () => {
    updated++
  })
  sockets[0].closed(4426, 'update')
  check(updated === 1, 'the protocol-mismatch close fired update (the pill path)')
  await sleep(1_200)
  check(sockets.length === 1, 'no reconnect followed a 4426 close')
  check(!link.connected, 'the link stays down after 4426')
}

// ── 4b. 4404: a no-room verdict stops the loop (no eternal redial of
// a dead code — the §10 council ship-blocker: reconnecting a verdict
// spins "Reconnecting…" forever instead of the honest message) ──
{
  const { sockets, link } = rig()
  sockets[0].open()
  let disconnected = 0
  link.on('disconnect', () => {
    disconnected++
  })
  sockets[0].closed(4404, 'no room')
  check(disconnected === 1, 'the no-room close fired disconnect (the onNoRoom path rides it)')
  await sleep(1_200)
  check(sockets.length === 1, 'no reconnect followed a 4404 close')
  check(!link.connected, 'the link stays down after 4404')
}

// ── 5. Manual disconnect: no reconnect, buffer abandoned ──
{
  const { sockets, link } = rig()
  // emit while still disconnected (the fake has not been opened)
  link.emit('room:create', () => {})
  const pending = (link as unknown as { pending: unknown[] }).pending
  check(pending.length === 1, 'the emit is buffered while disconnected')
  link.disconnect()
  check(pending.length === 0, 'the manual close abandoned the buffer')
  await sleep(1_200)
  check(sockets.length === 1, 'a manual disconnect never reconnects')
}

// ── 6. reconnect:false: one socket, forever (the suites' contract) ──
{
  const made: FakeSocket[] = []
  const manual = new Link(() => 'ws://test/ws', {
    makeSocket: () => {
      const s = new FakeSocket('ws://test/ws')
      made.push(s)
      return s
    },
    reconnect: false,
  })
  void manual
  made[0].closed(1006)
  await sleep(1_200)
  check(made.length === 1, 'reconnect:false never dials again')
}

// ── 7. A superseded mid-handshake attempt can never wedge the link ──
// The visibility kick can dial again while a previous attempt is still
// connecting. The stale attempt's late open must be closed on arrival,
// and its late close must not count as OUR disconnect (the wedge the
// verification review flagged).
{
  const made: FakeSocket[] = []
  const link = new Link(() => 'ws://test/ws', {
    makeSocket: () => {
      const s = new FakeSocket('ws://test/ws')
      made.push(s)
      return s
    },
  })
  // the first attempt is in flight (unopened); a kick dials again
  ;(link as unknown as { open: () => void }).open()
  check(made.length === 2, 'the supersede dial happened')
  const [stale, live] = made
  let connects = 0
  let disconnects = 0
  link.on('connect', () => {
    connects++
  })
  link.on('disconnect', () => {
    disconnects++
  })
  live.open() // the live attempt completes
  check(link.connected && connects === 1, 'the live attempt connected')
  // the STALE attempt completes late: it must be closed, not adopted
  let staleClosed = false
  const staleOnclose = stale.onclose
  stale.onclose = (e) => {
    staleClosed = true
    staleOnclose?.(e) // keep the Link's own (identity-guarded) path live
  }
  stale.open()
  await sleep(100)
  check(link.connected && connects === 1 && disconnects === 0, 'a stale open was closed, not adopted')
  check(staleClosed, 'the stale socket was closed on arrival')
  // and a stale death later is not our disconnect either
  stale.closed(1006)
  check(link.connected && disconnects === 0, 'a stale close is not our disconnect (no wedge)')
  link.disconnect()
}

console.log('')
if (failed > 0) {
  console.error(`LINK CHECK FAILED: ${failed} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\u2714 all link checks passed (${passed} checks)`)
// the open links hold ping intervals — exit explicitly, don't drain
process.exit(0)
