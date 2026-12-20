// ── The RoomDO test program (runs INSIDE workerd, against the real
// wrangler.jsonc bindings) ──
// The council's Phase 3 exit checks, driven deterministically: full
// room lifecycle over real WS upgrades through the DO stub, the alarm's
// three duties (decision fuse, auction grace, expiry wipe), the
// cross-DO reset handoff, the unknown-code minimal path, and the F9
// rule — a storage failure stops WRITES, never play.
//
// Run: npm run docheck

/// <reference types="@cloudflare/vitest-plugin/types" />
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import type { Env } from '../env.js'
import type { RoomDO } from '../room.js'

const ENV = env as unknown as Env

interface Frame {
  t?: string
  id?: number
  res?: { ok?: boolean; error?: string; code?: string; playerId?: string; token?: string; hostToken?: string }
  ev?: string
  data?: Record<string, unknown>
}

let seq = 0

// A tiny envelope client over a hibernatable socket the DO accepted.
class TestSock {
  closed: number | null = null
  private queue: Frame[] = []
  private waiters: Array<(f: Frame) => void> = []

  constructor(readonly ws: WebSocket) {
    ws.addEventListener('message', (e) => {
      const f = JSON.parse(String((e as MessageEvent).data)) as Frame
      const w = this.waiters.shift()
      if (w) w(f)
      else this.queue.push(f)
    })
    ws.addEventListener('close', (e) => {
      this.closed = (e as CloseEvent).code
    })
  }

  send(ev: string, data: Record<string, unknown> = {}): Promise<Frame['res']> {
    const id = ++seq
    const p = this.waitFor((f) => f.t === 'ack' && f.id === id)
    this.ws.send(JSON.stringify({ t: 'req', id, ev, data }))
    return p.then((f) => f.res)
  }

  // Take (and clear) every frame received but not yet consumed.
  drain(): Frame[] {
    return this.queue.splice(0)
  }

  next(ev: string): Promise<Record<string, unknown>> {
    return this.waitFor((f) => f.t === 'ev' && f.ev === ev).then((f) => (f.data ?? {}) as Record<string, unknown>)
  }

  private waitFor(match: (f: Frame) => boolean): Promise<Frame> {
    const i = this.queue.findIndex(match)
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0])
    return new Promise((resolve) => {
      const step = (f: Frame): void => {
        if (match(f)) resolve(f)
        else {
          this.queue.unshift(f)
          this.waiters.push(step)
        }
      }
      this.waiters.push(step)
    })
  }
}

async function mintRoom(): Promise<{ code: string; hostToken: string }> {
  const codes = ENV.CODES.get(ENV.CODES.idFromName('codes'))
  const minted = (await (await codes.fetch('https://codes/mint', { method: 'POST' })).json()) as { ok: boolean; code: string }
  expect(minted.ok).toBe(true)
  const stub = ENV.ROOMS.get(ENV.ROOMS.idFromName(minted.code))
  const init = (await (await stub.fetch('https://room/init', { method: 'POST', body: JSON.stringify({ code: minted.code }) })).json()) as {
    ok: boolean
    hostToken: string
  }
  expect(init.ok).toBe(true)
  return { code: minted.code, hostToken: init.hostToken }
}

async function dial(code: string): Promise<TestSock> {
  const stub = ENV.ROOMS.get(ENV.ROOMS.idFromName(code))
  const res = await stub.fetch(`https://do/ws/${code}?p=1`, { headers: { Upgrade: 'websocket' } })
  expect(res.status).toBe(101)
  const ws = res.webSocket as WebSocket
  ws.accept() // the proxied upgrade's client end needs accepting
  return new TestSock(ws)
}

const stubOf = (code: string) => ENV.ROOMS.get(ENV.ROOMS.idFromName(code))

// ── the full lifecycle: TV claims, phones join, a real game plays ──
test('room lifecycle end to end through the DO', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  const hj = await tv.send('room:hostJoin', { code, hostToken })
  expect(hj?.ok).toBe(true)

  const p1 = await dial(code)
  const p2 = await dial(code)
  const j1 = await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  const j2 = await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  expect(j1?.ok && j2?.ok).toBe(true)

  const started = await tv.send('game:start')
  expect(started?.ok).toBe(true)

  // the current player rolls for real
  const view = (await tv.next('view')) as { currentPlayerId?: string }
  const roller = view.currentPlayerId === j1?.playerId ? p1 : p2
  const roll = await roller.send('game:action', { type: 'roll' })
  expect(roll?.ok).toBe(true)

  // rejoin after a drop restores the seat
  const token = j1?.token ?? ''
  p1.ws.close()
  const back = await dial(code)
  const rj = await back.send('room:rejoin', { token })
  expect(rj?.ok).toBe(true)
  expect(rj?.playerId).toBe(j1?.playerId)
})

// ── the unknown-code minimal path: one read, zero writes, close 4404 ──
test('unknown code closes 4404 with nothing written', async () => {
  const junk = 'Q' + Math.random().toString(36).slice(2, 6).toUpperCase()
  const sock = await dial(junk)
  const closed = await new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), 5000)
    sock.ws.addEventListener('close', () => {
      clearTimeout(t)
      resolve(sock.closed)
    })
  })
  expect(closed).toBe(4404)
  const row = await runInDurableObject(stubOf(junk), (_instance, state) => state.storage.get('room'))
  expect(row).toBeUndefined()
})

// ── the decision fuse: the alarm plays the auto-roll ──
test('the alarm fires the deadline and the auto-action commits', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const p1 = await dial(code)
  const p2 = await dial(code)
  await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  await tv.send('game:start')

  const before = await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { state: { deadline: number | null } | null } | null }).room
    return room?.state?.deadline ?? null
  })
  expect(before).not.toBeNull()

  // move the deadline into the past on the LIVE object (the platform's
  // alarm runner calls alarm() on the live instance), then fire it
  await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { state: { deadline: number } | null } | null }).room
    if (room?.state) room.state.deadline -= 400_000
  })
  await runDurableObjectAlarm(stubOf(code))

  const after = await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { state: { dice: number[] | null } | null } | null }).room
    return room?.state?.dice ?? null
  })
  expect(after).not.toBeNull()
})

// ── the auction grace fuse: the alarm passes a long-gone seat ──
test('the alarm passes a gone seat mid-auction', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const p1 = await dial(code)
  const p2 = await dial(code)
  const j1 = await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  const j2 = await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  await tv.send('game:start')

  // shape the auction + a long-gone seat ON THE LIVE OBJECT (the alarm
  // runner calls alarm() on the live instance), then fire it
  const gone = j1?.playerId ?? 'p1'
  await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & {
      room: {
        graceKey: string | null
        state: {
          phase: string
          auction: { space: number; bid: number; bidder: string | null; passed: string[] }
        } | null
        players: Array<{ meta: { id: string }; socketId: string | null; disconnectedAt: number | null }>
      } | null
    }).room
    if (!room?.state) return
    room.state.phase = 'AUCTION'
    room.state.auction = { space: 6, bid: 40, bidder: j2?.playerId ?? 'p2', passed: [] }
    const seat = room.players.find((p) => p.meta.id === gone)
    if (seat) {
      seat.socketId = null
      seat.disconnectedAt = Date.now() - 20_000
    }
    room.graceKey = `aucgrace:6:${gone}:${Date.now() - 1000}`
  })
  await runDurableObjectAlarm(stubOf(code))

  const passed = await runInDurableObject(stubOf(code), (instance) => {
    type RoomView = {
      room: {
        graceKey: string | null
        state: {
          phase: string
          auction: { passed: string[] } | null
        } | null
      } | null
    }
    const room = (instance as unknown as RoomDO & RoomView).room
    return {
      graceKey: room?.graceKey ?? null,
      phase: room?.state?.phase ?? null,
      auction: room?.state?.auction ?? null,
      passed: room?.state?.auction?.passed ?? [],
    }
  })
  expect(passed.graceKey).toBeNull()
  // The pass committed — in this two-player shape the only non-bidder
  // passing CLOSES the auction instantly (the hammer falls, the
  // bidder wins the space); either way the room left the auction wait
  // on the gone seat's behalf.
  expect(passed.auction === null || passed.passed.includes(gone) || passed.phase !== 'AUCTION').toBe(true)
})

// ── expiry: the alarm closes an idle room and releases its code ──
test('an idle room expires, wipes its storage, releases its code', async () => {
  const { code } = await mintRoom()
  // no sockets ever attached: the alarm carries the expiry target

  await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { lastActive: number } | null }).room
    if (room) room.lastActive = Date.now() - 4 * 60 * 60 * 1000
  })
  await runDurableObjectAlarm(stubOf(code))

  const row = await runInDurableObject(stubOf(code), (_instance, state) => state.storage.get('room'))
  expect(row).toBeUndefined()
  const codes = ENV.CODES.get(ENV.CODES.idFromName('codes'))
  const has = (await (await codes.fetch(`https://codes/has?code=${code}`)).json()) as { live: boolean }
  expect(has.live).toBe(false)
})

// ── the reset: a cross-DO handoff with the F10 ordering ──
test('reset hands off to a fresh DO and wipes the old one', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const watcher = await dial(code)
  await watcher.send('room:watch', { code })
  const phone = await dial(code)
  await phone.send('room:join', { code, name: 'Cy', piece: 'C' })

  const movedP = watcher.next('room:moved')
  const closedP = phone.next('room:closed')
  const reset = await tv.send('room:reset')
  expect(reset?.ok).toBe(true)
  expect(typeof reset?.code).toBe('string')
  expect(reset?.code).not.toBe(code)

  const moved = await movedP
  expect(moved.code).toBe(reset?.code)
  expect(typeof moved.hostToken).toBe('string')
  const closedEvent = await closedP
  expect(closedEvent.code).toBe(reset?.code)

  // the old DO is wiped; the new code is live in the registry
  const oldRow = await runInDurableObject(stubOf(code), (_instance, state) => state.storage.get('room'))
  expect(oldRow).toBeUndefined()
  const codes = ENV.CODES.get(ENV.CODES.idFromName('codes'))
  const hasOld = (await (await codes.fetch(`https://codes/has?code=${code}`)).json()) as { live: boolean }
  const hasNew = (await (await codes.fetch(`https://codes/has?code=${reset?.code}`)).json()) as { live: boolean }
  expect(hasOld.live).toBe(false)
  expect(hasNew.live).toBe(true)

  // the fresh DO is a real room: the TV's new token claims it
  const tv2 = await dial(String(reset?.code))
  const hj = await tv2.send('room:hostJoin', { code: String(reset?.code), hostToken: String(moved.hostToken) })
  expect(hj?.ok).toBe(true)
})

// ── F9: a storage failure stops WRITES, never play ──
test('a quota-exhausted room keeps playing and broadcasts room:limited', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const p1 = await dial(code)
  const p2 = await dial(code)
  const j1 = await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  await tv.send('game:start')

  // break the storage writes (the quota-exhaustion equivalent)
  await runInDurableObject(stubOf(code), (_instance, state) => {
    const s = state as unknown as { storage: { put: () => Promise<unknown> } }
    s.storage.put = () => Promise.reject(new Error('quota exhausted (simulated)'))
  })

  const limitedP = p1.next('room:limited')
  const view = (await tv.next('view')) as { currentPlayerId?: string }
  const roller = view.currentPlayerId === j1?.playerId ? p1 : p2
  const roll = await roller.send('game:action', { type: 'roll' })
  expect(roll?.ok).toBe(true)

  const limited = await limitedP
  expect(limited.limited).toBe(true)

  // the roll still landed: the state moved in memory (F9 — play never
  // stops for the biller)
  const after = await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { state: { dice: number[] | null } | null } | null }).room
    return room?.state?.dice ?? null
  })
  expect(after).not.toBeNull()
})

// ── M1 (the verification review's MUST-FIX): the eviction-wake resume ──
// The F2 failure the review found: restoreRoomFromSnapshot is the IMPORT
// path — it nulls both fuse keys, and the validator rebuilds the state
// with the deadline fields nulled. A hibernation wake ran through it and
// lost the in-flight clock. This pin evicts the REAL DO mid-decision and
// asserts the wake resumes: fuse keys, the live absolute deadline, and
// the auto-play that fires at it.
test('an eviction wake resumes the in-flight decision clock (F2)', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const p1 = await dial(code)
  const p2 = await dial(code)
  await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  await tv.send('game:start')

  // the in-flight decision: mid-game, the roll wait is clocked
  const before = await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & {
      room: { timerKey: string | null; state: { deadline: number | null; turn: number } | null } | null
    }).room
    return { timerKey: room?.timerKey ?? null, deadline: room?.state?.deadline ?? null, turn: room?.state?.turn ?? 0 }
  })
  expect(before.timerKey).not.toBeNull()
  expect(before.deadline).not.toBeNull()

  // EVICT the object — the real hibernation-death (in-memory state gone;
  // the constructor's restore is the only path back)
  await evictDurableObject(stubOf(code))

  // any access re-runs the constructor; the wake must resume from the
  // row: the fuse key AND the live absolute deadline survive
  const after = await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & {
      room: { timerKey: string | null; state: { deadline: number | null; turn: number } | null } | null
    }).room
    return { timerKey: room?.timerKey ?? null, deadline: room?.state?.deadline ?? null, turn: room?.state?.turn ?? 0 }
  })
  expect(after.timerKey).toBe(before.timerKey)
  expect(after.deadline).toBe(before.deadline)
  expect(after.turn).toBe(before.turn)

  // and the resumed clock still plays: move the (surviving) deadline
  // into the past, fire the alarm, the auto-roll commits
  await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { state: { deadline: number } | null } | null }).room
    if (room?.state) room.state.deadline -= 400_000
  })
  await runDurableObjectAlarm(stubOf(code))
  const dice = await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { state: { dice: number[] | null } | null } | null }).room
    return room?.state?.dice ?? null
  })
  expect(dice).not.toBeNull()
})

// ── god export/import round trip inside the DO (the exit list) ──
test('god export/import round-trips through the DO', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const p1 = await dial(code)
  const p2 = await dial(code)
  await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  const started = await tv.send('game:start')
  expect(started?.ok).toBe(true)
  const rolled = await p1.send('game:action', { type: 'roll' })
  const rolled2 = await p2.send('game:action', { type: 'roll' })
  expect(rolled?.ok || rolled2?.ok).toBe(true)

  const exported = await tv.send('god:command', { cmd: 'export' })
  expect((exported as { ok?: boolean; snapshot?: unknown })?.ok).toBe(true)
  const snapshot = (exported as { snapshot?: { state?: { turn?: number } } }).snapshot
  expect(snapshot?.state?.turn).toBeGreaterThan(0)

  // import the same snapshot back: validated, applied, resumable
  const imported = await tv.send('god:command', { cmd: 'import', json: snapshot })
  expect((imported as { ok?: boolean })?.ok).toBe(true)
  const after = await runInDurableObject(stubOf(code), (instance) => {
    const room = (instance as unknown as RoomDO & { room: { state: { turn: number } | null } | null }).room
    return room?.state?.turn ?? 0
  })
  expect(after).toBe(snapshot?.state?.turn)
})

// ── concurrent-mint uniqueness (§5.7): parallel mints never collide ──
test('concurrent mints are all unique', async () => {
  const codes = ENV.CODES.get(ENV.CODES.idFromName('codes'))
  const mints = await Promise.all(
    Array.from({ length: 24 }, () => codes.fetch('https://codes/mint', { method: 'POST', body: '{}' })),
  )
  const bodies = await Promise.all(mints.map((r) => r.json()))
  expect(bodies.every((b) => (b as { ok?: boolean }).ok)).toBe(true)
  const set = new Set(bodies.map((b) => (b as { code?: string }).code))
  expect(set.size).toBe(bodies.length)
})

// ── the platform spine (§10): the game field + the agnostic lookup ──
// Every minted code carries its tenant; /lookup answers the agnostic
// join's question for live codes, misses for released/unknown ones; the
// schema migration back-fills pre-§10 rows as monopoly.
test('minted codes carry their game and /lookup answers the agnostic join', async () => {
  const codes = ENV.CODES.get(ENV.CODES.idFromName('codes'))

  // the default mint is monopoly (the back-compat tenant)
  const minted = (await (await codes.fetch('https://codes/mint', { method: 'POST', body: '{}' })).json()) as {
    ok: boolean
    code: string
    game: string
  }
  expect(minted.ok).toBe(true)
  expect(minted.game).toBe('monopoly')

  // a live code answers the lookup
  const live = (await (await codes.fetch(`https://codes/lookup?code=${minted.code}`)).json()) as {
    ok: boolean
    game?: string
  }
  expect(live.ok).toBe(true)
  expect(live.game).toBe('monopoly')

  // an explicit game rides the mint and the lookup
  const explicit = (await (await codes.fetch('https://codes/mint', { method: 'POST', body: JSON.stringify({ game: 'monopoly' }) })).json()) as {
    ok: boolean
    code: string
    game: string
  }
  expect(explicit.ok).toBe(true)
  expect(explicit.game).toBe('monopoly')
  const live2 = (await (await codes.fetch(`https://codes/lookup?code=${explicit.code}`)).json()) as { ok: boolean }
  expect(live2.ok).toBe(true)

  // an unknown game is refused — never a silent default at the mint
  const bad = await codes.fetch('https://codes/mint', { method: 'POST', body: JSON.stringify({ game: 'poker' }) })
  const badBody = (await bad.json().catch(() => null)) as { game?: string } | null
  expect(badBody?.game ?? 'monopoly').toBe('monopoly') // the registry defaults; the gateway 400s instead

  // release frees the code — the lookup misses afterwards
  await codes.fetch('https://codes/release', { method: 'POST', body: JSON.stringify({ code: minted.code }) })
  const miss = await codes.fetch(`https://codes/lookup?code=${minted.code}`)
  expect(miss.status).toBe(404)

  // a never-minted code misses too
  const never = await codes.fetch(`https://codes/lookup?code=QQQQQ`)
  expect(never.status).toBe(404)
})

// ── identity mutations are visible to the SAME handler's broadcast ──
// Regression: the DO read socket identity via deserializeAttachment(),
// a fresh copy per call, while the runtime mutates it in place and
// broadcasts in the same handler. A joining phone was still role-less
// when broadcastLobby ran (no lobby push → stuck on the join screen), a
// rejoining phone missed its view, and a kicked phone kept its identity.
const within = <T>(p: Promise<T>, ms = 1500): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))])

test('a joining phone gets its own lobby push', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  expect((await tv.send('room:hostJoin', { code, hostToken }))?.ok).toBe(true)
  const p1 = await dial(code)
  const j1 = await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  expect(j1?.ok).toBe(true)
  const lobby = await within(p1.next('lobby'))
  expect(lobby).not.toBe('timeout')
  const players = (lobby as { players?: Array<{ id?: string }> }).players ?? []
  expect(players.some((p) => p.id === j1?.playerId)).toBe(true)
})

test('a rejoining phone gets its view straight away', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const p1 = await dial(code)
  const p2 = await dial(code)
  const j1 = await p1.send('room:join', { code, name: 'Ana', piece: 'A' })
  await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  expect((await tv.send('game:start'))?.ok).toBe(true)
  p1.ws.close()
  const back = await dial(code)
  const rj = await back.send('room:rejoin', { token: j1?.token ?? '' })
  expect(rj?.ok).toBe(true)
  expect(await within(back.next('view'))).not.toBe('timeout')
})

test('a kicked phone loses its identity and its pushes', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  await tv.send('room:hostJoin', { code, hostToken })
  const p1 = await dial(code)
  const p2 = await dial(code)
  await p1.send('room:join', { code, name: 'Ana', piece: 'A' }) // first seat = party host
  const j2 = await p2.send('room:join', { code, name: 'Bo', piece: 'B' })
  expect((await p1.send('room:kick', { playerId: j2?.playerId }))?.ok).toBe(true)
  expect(await within(p2.next('kicked'))).not.toBe('timeout')
  await new Promise((r) => setTimeout(r, 200))
  p2.drain()
  // a later lobby change must no longer reach the kicked phone
  expect((await p1.send('room:rename', { name: 'Anabel' }))?.ok).toBe(true)
  await new Promise((r) => setTimeout(r, 400))
  expect(p2.drain().filter((f) => f.ev === 'lobby')).toHaveLength(0)
  // and it can no longer act as the seat it lost
  const act = await p2.send('room:rename', { name: 'Ghost' })
  expect(act?.ok).toBe(false)
})

// ── hibernation wakes keep an empty lobby and a mirror's rank ──
// Regression: restoreRow validated with minSeats 1, so the first wake of
// a lobby nobody had joined yet (the TV on its QR screen) wiped the room
// and the first phone got 4404. And the restore put watchers into
// hostSockets, handing a mirror screen host powers after any wake.
test('an empty lobby survives a hibernation wake and still takes joins', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  expect((await tv.send('room:hostJoin', { code, hostToken }))?.ok).toBe(true)
  await evictDurableObject(stubOf(code))
  const p = await dial(code)
  const j = await p.send('room:join', { code, name: 'Ana', piece: 'A' })
  expect(p.closed).toBeNull()
  expect(j?.ok).toBe(true)
})

test('a mirror screen stays view-only after a hibernation wake', async () => {
  const { code, hostToken } = await mintRoom()
  const tv = await dial(code)
  expect((await tv.send('room:hostJoin', { code, hostToken }))?.ok).toBe(true)
  const mirror = await dial(code)
  expect((await mirror.send('room:watch', { code }))?.ok).toBe(true)
  expect((await mirror.send('room:settings', { turnTimeoutMs: 60_000 }))?.ok).toBe(false)
  await evictDurableObject(stubOf(code))
  expect((await mirror.send('room:settings', { turnTimeoutMs: 60_000 }))?.ok).toBe(false)
  expect((await mirror.send('room:reset'))?.ok).toBe(false)
  // the real TV keeps its powers through the wake
  expect((await tv.send('room:settings', { turnTimeoutMs: 60_000 }))?.ok).toBe(true)
})
