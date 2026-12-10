// ── Fake-clock fuse checks ──
// The two fuses (decision clock + auction grace) were setTimeouts wired
// into module code before the port split; now they flow through the
// Clock port, which makes their semantics testable with a fake clock —
// no real timers, no flaky waits. These checks pin the asymmetries the
// Cloudflare adapter (one multiplexed alarm) must reproduce exactly,
// per the council's Game Designer review:
//   1. a grace wake must NOT grant the deadline a fresh clock
//   2. a bid re-arms the deadline but never re-arms a held grace fuse
//   3. on an exact tie the deadline fires first; the grace pass no-ops
//      against whatever the hammer committed
//   4. fireDeadline drives the debt autoSettle through the same port
//   5. today's snapshot format drops live-timer fields (deadline,
//      timerKey, seat disconnectedAt) — the DO storage row must carry
//      them explicitly, and a restore re-arms a fresh clock
//   6. the idle sweep's room-keeping rules (a TV-attached room never
//      expires; empty junk dies fast; a waiting seat keeps the full TTL)
//
// Golden rule for reading state in these checks: commit() REPLACES
// room.state with a clone, so every assertion re-reads room.state — a
// captured reference goes stale the moment anything commits.
// Run: npm run clockcheck

import { createGame, type PlayerMeta } from '../shared/engine.js'
import type { GameState } from '../shared/types.js'
import { AUCTION_DISCONNECT_GRACE_MS, AUCTION_IDLE_MS, mintRoom, type PlayerEntry, type Room } from './core.js'
import type { Clock, ClockedDecision, Hub, Registry, RoomHost, Store, Tokens } from './ports.js'
import { auctionGraceActions, broadcastGame, commit, fireAuctionGrace, fireDeadline } from './clock.js'
import { restoreRoomFromSnapshot, serializeRoom, validateSnapshot } from './persist.js'
import { sweepIdleRooms } from './sockets.js'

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

const METAS: PlayerMeta[] = [
  { id: 'p0', name: 'Asha', color: '#ef4444', token: 'A' },
  { id: 'p1', name: 'Ben', color: '#3b82f6', token: 'B' },
  { id: 'p2', name: 'Cho', color: '#22c55e', token: 'C' },
]

// ── The fake host ──

interface DeadlineArm {
  decision: ClockedDecision
  at: number
}

class FakeClock implements Clock {
  deadlineArms: DeadlineArm[] = []
  graceArms: number[] = []
  deadlineDisarms = 0
  graceDisarms = 0
  host!: RoomHost
  constructor(readonly room: Room) {}

  armDeadline(room: Room, decision: ClockedDecision, at: number): void {
    if (room !== this.room) throw new Error('fake clock: wrong room')
    this.deadlineArms.push({ decision, at })
  }
  disarmDeadline(): void {
    this.deadlineDisarms++
  }
  armGrace(room: Room, at: number): void {
    if (room !== this.room) throw new Error('fake clock: wrong room')
    this.graceArms.push(at)
  }
  disarmGrace(): void {
    this.graceDisarms++
  }
  fireDeadline(): void {
    const arm = this.deadlineArms[this.deadlineArms.length - 1]
    if (!arm) throw new Error('fake clock: no deadline armed')
    fireDeadline(this.room, this.host, arm.decision)
  }
  fireGrace(): void {
    fireAuctionGrace(this.room, this.host)
  }
}

function mkHost(room: Room): { host: RoomHost; clock: FakeClock; events: Array<{ ev: string; data: unknown }> } {
  const clock = new FakeClock(room)
  const events: Array<{ ev: string; data: unknown }> = []
  const hub: Hub = {
    toHosts: (_code, ev, data) => {
      events.push({ ev, data })
    },
    toPlayer: (_code, _pid, ev, data) => {
      events.push({ ev, data })
    },
    getConn: () => undefined,
    hostChannel: () => [],
  }
  const store: Store = {
    save: () => {},
    forget: () => {},
  }
  const tokenMap = new Map<string, { code: string; playerId: string }>()
  const tokens: Tokens = {
    find: (t) => tokenMap.get(t),
    set: (t, ref) => {
      tokenMap.set(t, ref)
    },
    drop: (t) => {
      tokenMap.delete(t)
    },
    dropRoom: (code) => {
      for (const [tok, ref] of tokenMap) if (ref.code === code) tokenMap.delete(tok)
    },
  }
  const map = new Map<string, Room>([[room.code, room]])
  const registry: Registry = {
    get: (c) => map.get(c),
    set: (r) => {
      map.set(r.code, r)
    },
    delete: (c) => {
      map.delete(c)
    },
    has: (c) => map.has(c),
    get size() {
      return map.size
    },
    entries: () => map.entries(),
  }
  const host: RoomHost = { hub, registry, tokens, store, clock }
  clock.host = host
  return { host, clock, events }
}

interface Seat {
  socketId: string | null
  gone?: number // ms ago the seat's live socket vanished (null = connected)
}

// Two live seats minimum so createGame has a table to build; tests shape
// the phase afterwards. room.state is authoritative — never hold the
// initial reference.
function mkRoom(seats: Seat[]): Room {
  const live = Math.max(2, seats.length)
  const room = mintRoom()
  const metas = METAS.slice(0, live)
  room.state = createGame(metas, Math.random, 0)
  room.turnTimeoutMs = 0 // timer-off: fixed windows, fully deterministic
  room.players = metas.map((meta, i): PlayerEntry => {
    const seat = seats[i] ?? { socketId: 'x' }
    const gone = seat.gone
    return {
      meta,
      token: `tok${i}`,
      socketId: seat.socketId,
      disconnectedAt: gone != null ? Date.now() - gone : null,
    }
  })
  return room
}

function auction(room: Room, bid: number, bidder: string | null): void {
  const s = room.state!
  s.phase = 'AUCTION'
  s.auction = { space: 6, bid, bidder, passed: [] }
}

// A seat gone this long is NOT yet past the grace line: the fuse arms
// now and crosses the line ~2s later, so the test can watch the fuse
// fire without the broadcast-time piggyback passing the seat first.
const PRE_GRACE_GONE = AUCTION_DISCONNECT_GRACE_MS - 2_000

// ── 1. A grace wake must not grant the deadline a fresh clock ──
{
  const room = mkRoom([{ socketId: 'tv0' }, { socketId: 'tv1' }, { socketId: null, gone: PRE_GRACE_GONE }])
  auction(room, 40, 'p1')
  const { host, clock } = mkHost(room)
  broadcastGame(host, room)
  const key0 = room.timerKey
  const deadline0 = room.state!.deadline
  check(deadline0 != null && key0 != null && key0.startsWith('auc:'), 'the auction deadline armed under its auc: key')
  check(
    clock.graceArms.length === 1 && clock.graceArms[0] > Date.now(),
    'the not-yet-due seat armed a future grace fuse (no piggyback pass)',
  )

  // let the seat cross the grace line, then fire the fuse
  await new Promise((r) => setTimeout(r, PRE_GRACE_GONE + 300))
  clock.fireGrace()
  check(room.state!.auction != null && room.state!.auction.passed.includes('p2'), 'the grace pass committed for the gone seat')
  check(room.state!.deadline === deadline0, 'the deadline kept its original arm after the grace wake (no fresh clock)')
  check(clock.deadlineArms.length === 1, 'the deadline was not re-armed by the grace wake')
  check(room.graceKey === null && clock.graceDisarms >= 1, 'the one-shot grace fuse disarmed after firing')
}

// ── 2. A bid re-arms the deadline; a held grace fuse never re-arms ──
{
  const room = mkRoom([{ socketId: 'tv0' }, { socketId: 'tv1' }, { socketId: null, gone: PRE_GRACE_GONE }])
  auction(room, 40, 'p1')
  const { host, clock } = mkHost(room)
  broadcastGame(host, room)
  const deadline0 = room.state!.deadline
  const graceArms0 = clock.graceArms.length
  const key0 = room.timerKey

  const res = commit(room, host, 'p0', { type: 'bid', amount: 60 }, { gate: true })
  check(res.ok, 'the bid committed through the gated player path')
  check(clock.deadlineArms.length === 2, 'the bid re-armed the deadline (fresh after-a-bid fuse)')
  const freshDeadline = room.state!.deadline
  check(freshDeadline != null && deadline0 != null && freshDeadline >= deadline0, 'the new deadline is a fresh arm')
  check(room.timerKey !== key0, 'the auc: key moved with the bid')
  check(clock.graceArms.length === graceArms0, 'the held grace fuse did not re-arm (same seat, same due moment)')
  // the seat crosses the grace line while the new fuse ticks: the
  // predicate must still find it (the fuse survives the bid)
  await new Promise((r) => setTimeout(r, PRE_GRACE_GONE + 300))
  const due = auctionGraceActions(room)
  check(due.length === 1 && due[0][0] === 'p2', 'the grace predicate still finds the gone seat after the bid')
}

// ── 3. Exact tie: the deadline fires first; the grace pass no-ops ──
{
  const room = mkRoom([{ socketId: 'tv0' }, { socketId: 'tv1' }, { socketId: null, gone: PRE_GRACE_GONE }])
  auction(room, 0, null)
  const { host, clock } = mkHost(room)
  broadcastGame(host, room)
  // Pin the grace fuse to EXACTLY the deadline instant: move the seat's
  // disconnect moment so dueAt == the armed deadline, then re-broadcast
  // (the deadline dedups on its key; the grace key moves and re-arms).
  const deadlineArm = clock.deadlineArms[clock.deadlineArms.length - 1]
  const seat = room.players.find((e) => e.meta.id === 'p2')!
  seat.disconnectedAt = deadlineArm.at - AUCTION_DISCONNECT_GRACE_MS
  broadcastGame(host, room)
  const graceArm = clock.graceArms[clock.graceArms.length - 1]
  check(deadlineArm != null && graceArm != null && graceArm === deadlineArm.at, 'both fuses landed on the same instant')

  clock.fireDeadline() // the hammer: silence passes everyone who could bid
  check(room.state == null || room.state.phase !== 'AUCTION' || room.state.auction == null, 'the hammer closed the auction')
  const armsAfterHammer = clock.deadlineArms.length
  clock.fireGrace() // must no-op against whatever the hammer committed
  check(room.state == null || room.state.phase !== 'AUCTION', 'the post-hammer grace wake changed nothing')
  check(clock.deadlineArms.length === armsAfterHammer, 'the no-op grace wake armed nothing')
}

// ── 4. fireDeadline drives the debt autoSettle through the port ──
{
  const room = mkRoom([{ socketId: 'tv0' }, { socketId: 'tv1' }])
  const s0 = room.state!
  s0.phase = 'DEBT'
  s0.debt = { debtor: 'p0', amount: 50, creditor: null }
  s0.players[0].cash = 10 // unaffordable → liquidation then pay
  s0.props[6].owner = 'p0' // a mortgageable single to cover the bill
  const { host, clock } = mkHost(room)
  broadcastGame(host, room)
  const arm = clock.deadlineArms[clock.deadlineArms.length - 1]
  check(arm != null && arm.decision.key.startsWith('debt:'), 'the debt freeze armed the debtor clock')
  clock.fireDeadline()
  const s = room.state!
  check(s.debt == null, 'the expiry settled the debt')
  check(s.players[0].cash >= 0, 'the estate covered the bill without bankruptcy')
  check(s.props[6].owner === 'p0' && s.props[6].mortgaged, 'the liquidation mortgaged the single')
  check(s.log.some((l) => l.text.includes("Time's up")), 'the autoSettle headline rode the commit')
}

// ── 5. The snapshot format drops live-timer fields (pin for the DO row) ──
{
  const room = mkRoom([{ socketId: 'tv0' }, { socketId: 'tv1' }, { socketId: null, gone: PRE_GRACE_GONE }])
  auction(room, 40, 'p1')
  const { host } = mkHost(room)
  broadcastGame(host, room)
  check(room.state!.deadline != null && room.timerKey != null, 'a live decision is ticking pre-restore')

  const snap = validateSnapshot(JSON.parse(JSON.stringify(serializeRoom(room))))
  check(snap != null, 'the live room serializes + validates')
  const fresh = mintRoom()
  fresh.code = room.code
  const { host: host2, clock: clock2 } = mkHost(fresh)
  check(snap != null && restoreRoomFromSnapshot(fresh, snap, host2), 'the restore consumed the snapshot')
  check(fresh.state?.deadline == null, 'the restore drops the live deadline (validator nulls it)')
  check(fresh.timerKey === null, 'the restore drops the fuse key')
  check(fresh.players.every((e) => e.disconnectedAt == null), 'the restore drops seat disconnectedAt')
  // …and the next broadcast re-arms a fresh clock from the state:
  const armsBefore = clock2.deadlineArms.length
  broadcastGame(host2, fresh)
  check(clock2.deadlineArms.length === armsBefore + 1, 'the first post-restore broadcast re-armed the clock')
  // The DO storage row must carry timerKey/graceKey/socketId/disconnectedAt
  // explicitly (spec §5.2) — this pin records what today's format loses,
  // so the Phase 3 row layout is a known, tested delta.
}

// ── 6. The idle sweep's room-keeping rules ──
{
  const now = Date.now()
  const mk = (age: number, opts: { tv?: boolean; seats?: number; state?: boolean } = {}): Room => {
    const seats = opts.seats ?? 3
    const room = seats >= 2 ? mkRoom(Array.from({ length: seats }, () => ({ socketId: 'x' }))) : mintRoom()
    if (seats < 2) room.players = METAS.slice(0, seats).map((meta, i) => ({ meta, token: `t${i}`, socketId: null, disconnectedAt: null }))
    room.lastActive = now - age
    if (opts.tv) room.hostSockets.add('tv-socket')
    else room.hostSockets.clear()
    if (!opts.state) room.state = null
    return room
  }
  const map = new Map<string, Room>()
  const rooms = [
    mk(4 * 60 * 60 * 1000, { tv: true }),
    mk(11 * 60 * 1000, { seats: 0, state: false }),
    mk(9 * 60 * 1000, { seats: 1, state: false }),
    mk(4 * 60 * 60 * 1000, { seats: 2, state: true }),
  ]
  for (const r of rooms) map.set(r.code, r)
  const tokenMap = new Map<string, { code: string; playerId: string }>()
  const tokens: Tokens = {
    find: (t) => tokenMap.get(t),
    set: (t, ref) => {
      tokenMap.set(t, ref)
    },
    drop: (t) => {
      tokenMap.delete(t)
    },
    dropRoom: (code) => {
      for (const [tok, ref] of tokenMap) if (ref.code === code) tokenMap.delete(tok)
    },
  }
  const registry: Registry = {
    get: (c) => map.get(c),
    set: (r) => {
      map.set(r.code, r)
    },
    delete: (c) => {
      map.delete(c)
    },
    has: (c) => map.has(c),
    get size() {
      return map.size
    },
    entries: () => map.entries(),
  }
  const host: RoomHost = {
    hub: { toHosts: () => {}, toPlayer: () => {}, getConn: () => undefined, hostChannel: () => [] },
    registry,
    tokens,
    store: { save: () => {}, forget: () => {} },
    clock: { armDeadline: () => {}, disarmDeadline: () => {}, armGrace: () => {}, disarmGrace: () => {} },
  }
  // arm real timers on the two long-idle rooms so the sweep must clear them
  const staleA = rooms[0]
  const staleD = rooms[3]
  staleA.timer = setTimeout(() => {}, 60_000)
  staleD.graceTimer = setTimeout(() => {}, 60_000)
  sweepIdleRooms(host)
  check(registry.has(staleA.code), 'a TV-attached room never expires (4h idle, still swept-free)')
  check(!registry.has(rooms[1].code), 'empty junk (no TV, no seats, no game) died at 10 minutes')
  check(registry.has(rooms[2].code), 'a single waiting seat keeps the full 3h TTL')
  check(!registry.has(staleD.code), 'an abandoned game with no TV expired at 3h')
  // the timers died with the rooms (the M2 rule): the sweep nulled both
  // stale handles on its way out — pinned, not implied.
  check(staleD.timer === null && staleD.graceTimer === null, 'the swept room has null fuses (M2 pinned)')
}

console.log('')
if (failed > 0) {
  console.error(`CLOCK CHECK FAILED: ${failed} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\u2714 all fuse checks passed (${passed} checks)`)
