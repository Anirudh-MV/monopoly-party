// ── RoomDO: the Durable Object adapter ──
// One instance per room code, implementing the same four ports the Node
// adapter does (ports.ts) over the DO's native machinery:
//   - Hub: ctx.getWebSockets() + the role attachment on each socket
//   - Registry: the room itself (this.room) — a DO IS one room
//   - Tokens: the players list (the seats are the index)
//   - Store: one SQLite row per commit (v:2 = the v:1 export format +
//     the live-timer fields the Game Designer ruled the DO row must
//     carry: fuse keys, seat disconnect times, lastActive)
//   - Clock: ONE storage alarm multiplexed over min(deadline, grace,
//     expiry), fully re-derivable from the persisted row — a
//     hibernation wake resumes the in-flight clock instead of re-arming
//     a fresh duration (council finding F2)
//
// Hibernation: sockets stay attached across eviction; their identity +
// rate bucket live in the attachment. The constructor wakes cheap: one
// row read (~66KB measured max, well under the 8MB value cap) — inside
// the 2ms constructor budget the spec pins.
//
// The event table is shared with Node (dispatch.ts): the handler bodies
// the suites certify on Node are the bodies this DO serves.

import { DurableObject } from 'cloudflare:workers'
import {
  EMPTY_ROOM_TTL_MS,
  mintRoom,
  promoteHostOnDisconnect,
  ROOM_TTL_MS,
  type Room,
  type SocketData,
} from '../server/core.js'
import { auctionGraceActions, broadcast, fireAuctionGrace, fireDeadline } from '../server/clock.js'
import { restoreRoomFromSnapshot, serializeRoom, validateSnapshot, type RoomSnapshot } from '../server/persist.js'
import { blockingDecision } from '../shared/rules.js'
import { CODE_RE } from '../shared/codes.js'
import type { ClockedDecision, Conn, Hub, Registry, RoomHost, Store, Tokens } from '../server/ports.js'
import { ackFrame, dispatchFrame, evFrame, freshBucket, makeHandlers, type RateBucket } from '../server/dispatch.js'
import type { Env } from './env.js'

// The per-socket attachment: the SocketData the runtime mutates
// (code/role/playerId), plus the identity and rate bucket that must
// survive hibernation. Structured-cloneable, far under the 16KB cap.
interface Att extends SocketData {
  sid: string
  bucket: RateBucket
}

// v:2 storage row — the v:1 export format plus the F2 live-timer
// fields. hostSockets/seat socketIds are NOT persisted: they are
// re-derived from the live socket attachments on every wake.
// deadline/deadlineFor ride here too: the IMPORT path deliberately
// drops a live deadline (persist.ts rebuilds the state with them
// nulled — "imports are not hibernation wakes"), so the wake re-applies
// them from the row AFTER the restore, never through it.
interface RoomRowV2 extends RoomSnapshot {
  v: 2
  timerKey: string | null
  graceKey: string | null
  lastActive: number
  disconnectedAt: Array<number | null> // per seat, aligned with players
  deadline: number | null
  deadlineFor: string | null
}

// A send to a socket that is mid-close throws; one dying phone must not
// abort the broadcast loop for everyone else at the table.
function sendSafe(ws: WebSocket, frame: string): void {
  try {
    ws.send(frame)
  } catch {
    /* closing/closed — its close handler does the bookkeeping */
  }
}

const NO_ROOM_CLOSE = 4404 // unknown-code close: the client maps it to "No room with that code"

export class RoomDO extends DurableObject<Env> {
  private room: Room | null = null
  private limited = false // rows-written quota exhausted: writes stop, play continues (F9)
  private host!: RoomHost
  private lastAlarmAt: number | null = null
  private alarmWriteFailed = false // a rejected alarm write — the next rearm retries it
  // The LIVE attachment per socket, keyed by its sid. The runtime mutates
  // SocketData in place (join/rejoin set role+playerId, kick/stale-clear
  // wipe them) and then broadcasts in the SAME handler — so every read
  // must see those mutations immediately. deserializeAttachment() hands
  // back a fresh copy each call: reading it directly meant a joining
  // phone was still role-less when broadcastLobby ran (it never got its
  // lobby push and sat on the join screen), a rejoining phone missed its
  // view, and a kicked/stale socket kept its identity forever because
  // the mutation landed on a throwaway copy. All reads go through attOf;
  // flushAtts() persists the cache (hibernation survival) after every
  // event the DO handles.
  private atts = new Map<string, Att>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // The keepalive is answered at the edge without waking this object
    // (spec §5.4): browser JS cannot send protocol pings, so the Link
    // shim's app-level "ping" text is auto-responded here.
    // (WebSocketRequestResponsePair is an ambient workers global.)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    void ctx.blockConcurrencyWhile(async () => {
      // The stored alarm is the truth a wake resumes from — seed
      // lastAlarmAt from it so the constructor's rearm doesn't rewrite
      // an unchanged alarm (§5.3: setAlarm writes a row, arm only on
      // real change).
      this.lastAlarmAt = (await ctx.storage.getAlarm()) ?? null
      const row = (await ctx.storage.get<RoomRowV2>('room')) ?? null
      this.host = this.buildHost()
      if (row) await this.restoreRow(row)
      this.rearm()
    })
  }

  // ── HTTP entry points: /init (gateway-minted code) + the WS upgrade ──

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/init' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { code?: unknown; turnTimeoutMs?: unknown; roundsCap?: unknown } | null
      const code = typeof body?.code === 'string' ? body.code.toUpperCase() : ''
      if (!CODE_RE.test(code)) return Response.json({ ok: false, error: 'Bad room code' }, { status: 400 })
      if (this.room) return Response.json({ ok: false, error: 'exists' }, { status: 409 })
      // The timer/cap preferences ride the init when the caller has
      // them (the reset handoff); defaults otherwise (a fresh create).
      const turnTimeoutMs =
        typeof body?.turnTimeoutMs === 'number' && Number.isInteger(body.turnTimeoutMs)
          ? Math.max(0, Math.min(3_600_000, body.turnTimeoutMs))
          : undefined
      const roundsCap =
        typeof body?.roundsCap === 'number' && Number.isInteger(body.roundsCap)
          ? Math.max(0, Math.min(999, body.roundsCap))
          : undefined
      this.room = { ...mintRoom(turnTimeoutMs, roundsCap), code }
      this.host.registry.set(this.room)
      await this.saveRow()
      return Response.json({ ok: true, code, hostToken: this.room.hostToken, urls: this.joinUrls(code) })
    }
    // Unknown-code path, minimal by council demand: one read (the wake),
    // zero writes, immediate close with a distinct code.
    if (!this.room) return this.noRoom()
    // Protocol generation check (belt-and-braces vs the atomic single
    // worker deploy): a stale tab is closed 4426 and the Link fires the
    // update pill directly.
    const proto = Number(url.searchParams.get('p'))
    const pair = new WebSocketPair()
    const server = pair[1]
    this.ctx.acceptWebSocket(server)
    const att: Att = { ...({} as SocketData), sid: crypto.randomUUID(), bucket: freshBucket() }
    server.serializeAttachment(att)
    this.atts.set(att.sid, att)
    if (!(proto >= Number(this.env.PROTOCOL_MIN)) || !(proto <= Number(this.env.PROTOCOL_MAX))) {
      server.close(4426, 'update')
    }
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  // The one read path for a socket's identity (see `atts`).
  private attOf(ws: WebSocket): Att {
    const stored = ws.deserializeAttachment() as Att
    const live = this.atts.get(stored.sid)
    if (live) return live
    this.atts.set(stored.sid, stored)
    return stored
  }

  // Persist every cached attachment back onto its socket, so the
  // mutations survive hibernation; drop cache rows for sockets gone.
  private flushAtts(): void {
    const seen = new Set<string>()
    for (const ws of this.ctx.getWebSockets()) {
      const sid = (ws.deserializeAttachment() as Att).sid
      const live = this.atts.get(sid)
      seen.add(sid)
      if (!live) continue
      try {
        ws.serializeAttachment(live)
      } catch {
        /* a socket mid-close can refuse; its identity no longer matters */
      }
    }
    for (const sid of this.atts.keys()) if (!seen.has(sid)) this.atts.delete(sid)
  }

  private noRoom(): Response {
    const pair = new WebSocketPair()
    const server = pair[1]
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ ...({} as SocketData), sid: crypto.randomUUID(), bucket: freshBucket() })
    server.close(NO_ROOM_CLOSE, 'no room')
    return new Response(null, { status: 101, webSocket: pair[0] })
  }

  // ── The four ports ──

  private buildHost(): RoomHost {
    const self = this
    const registry: Registry = {
      get: (code) => (self.room && self.room.code === code ? self.room : undefined),
      set: (room) => {
        self.room = room
      },
      delete: (code) => {
        if (self.room?.code === code) self.room = null
      },
      has: (code) => self.room?.code === code,
      get size() {
        return self.room ? 1 : 0
      },
      entries: function* () {
        if (self.room) yield [self.room.code, self.room] as [string, Room]
      },
    }
    const tokens: Tokens = {
      // The seats ARE the index (a <=8 player scan).
      find: (t) => {
        const e = self.room?.players.find((p) => p.token === t)
        return e && self.room ? { code: self.room.code, playerId: e.meta.id } : undefined
      },
      set: (t, ref) => {
        const e = self.room?.players.find((p) => p.meta.id === ref.playerId)
        if (e) e.token = t
      },
      // Dropping a dead token must make it unfindable even though the
      // seat (and its token string) may live on in the players list —
      // scramble the entry's copy, exactly like the Node map delete.
      drop: (t) => {
        const e = self.room?.players.find((p) => p.token === t)
        if (e) e.token = `dead:${crypto.randomUUID()}`
      },
      dropRoom: () => {
        // The DO's restore replaces room.players wholesale after this.
      },
    }
    const hub: Hub = {
      toHosts: (code, ev, data) => {
        const frame = evFrame(ev, data)
        for (const ws of self.ctx.getWebSockets()) {
          const att = self.attOf(ws)
          if (att.code === code && (att.role === 'host' || att.role === 'watcher')) sendSafe(ws, frame)
        }
      },
      toPlayer: (code, pid, ev, data) => {
        const frame = evFrame(ev, data)
        for (const ws of self.ctx.getWebSockets()) {
          const att = self.attOf(ws)
          if (att.code === code && att.role === 'player' && att.playerId === pid) sendSafe(ws, frame)
        }
      },
      getConn: (sid) => {
        for (const ws of self.ctx.getWebSockets()) {
          const att = self.attOf(ws)
          if (att.sid === sid) return self.toConn(ws, att)
        }
        return undefined
      },
      hostChannel: (code) => {
        const out: Conn[] = []
        for (const ws of self.ctx.getWebSockets()) {
          const att = self.attOf(ws)
          if (att.code === code && (att.role === 'host' || att.role === 'watcher')) out.push(self.toConn(ws, att))
        }
        return out
      },
    }
    const store: Store = {
      save: (room) => {
        void self.saveRow(room)
      },
      forget: () => {
        /* dissolution is handled by the reset handoff / expiry */
      },
    }
    const clock = {
      // The runtime has already set the dedup keys and the state's
      // deadline fields; the mechanism only re-derives min(deadline,
      // grace, expiry) from the persisted shape — no memory state, so a
      // hibernation wake cannot lose or reset a fuse.
      armDeadline: () => self.rearm(),
      disarmDeadline: () => self.rearm(),
      armGrace: () => self.rearm(),
      disarmGrace: () => self.rearm(),
    }
    return { hub, registry, tokens, store, clock }
  }

  private toConn(ws: WebSocket, att: Att): Conn {
    return {
      id: att.sid,
      data: att,
      emit: (ev, payload) => {
        sendSafe(ws, evFrame(ev, payload))
      },
      // Membership IS the attachment (code/role/pid); channel joins are
      // the runtime's Node-era mechanics and are deliberately no-ops.
      join: () => {},
      leave: () => {},
    }
  }

  private joinUrls(code: string): string[] {
    const base = this.env.PAGE_HOST ? `https://${this.env.PAGE_HOST}` : ''
    return base ? [`${base}/join?code=${code}`] : []
  }

  // ── Persistence: one row per commit ──
  // SQLite-backed DO billing counts ROWS, not bytes — one put per commit
  // is the minimum possible write count, and the plan's log-split
  // (shaped for KV-style size billing) gains nothing here. Recorded as
  // a deviation from the spec's §5 layout: same row count either way,
  // far simpler, and the F2 fields ride the same row.
  private async saveRow(room: Room | null = null): Promise<void> {
    const r = room ?? this.room
    if (!r) return
    try {
      const row: RoomRowV2 = {
        ...serializeRoom(r),
        v: 2,
        timerKey: r.timerKey,
        graceKey: r.graceKey,
        lastActive: r.lastActive,
        disconnectedAt: r.players.map((p) => p.disconnectedAt ?? null),
        // the LIVE absolute deadline — a wake resumes from this, never
        // from a re-armed fresh duration (F2)
        deadline: r.state?.deadline ?? null,
        deadlineFor: r.state?.deadlineFor ?? null,
      }
      await this.ctx.storage.put('room', row)
      // every successful write re-derives the alarm: the expiry target
      // moves with lastActive, and a freshly-initialized room arms its
      // first alarm right here (the empty-lobby 10-minute fuse).
      this.rearm()
      if (this.limited) {
        // writes recovered (quota reset) — tell the room it's back
        this.limited = false
        this.sendAll('room:limited', { limited: false })
      }
    } catch (e) {
      // F9: quota exhaustion stops WRITES, never play — auto-plays and
      // the watchdog keep running against in-memory state; the UX shows
      // the resume time. The limited flag is in-memory only: after
      // 00:00 UTC the next successful write clears it.
      if (!this.limited) {
        this.limited = true
        console.error(`[store] room ${r.code}: writes exhausted — play continues, notifying (${String(e).slice(0, 80)})`)
        this.sendAll('room:limited', { limited: true })
      }
    }
  }

  private sendAll(ev: string, data: unknown): void {
    const frame = evFrame(ev, data)
    for (const ws of this.ctx.getWebSockets()) sendSafe(ws, frame)
  }

  private async restoreRow(row: RoomRowV2): Promise<void> {
    // The row was written by this same code, but the restore keeps the
    // cheap defense: validate like a boot restore, wipe on failure (the
    // quarantine equivalent). minSeats 0: a freshly-created lobby (the
    // TV on the QR screen, nobody joined yet) and a lobby everyone left
    // are LIVE rooms with zero seats. With minSeats 1 the first
    // hibernation wake (~10s of quiet — the TV's pings are answered at
    // the edge and never wake the DO) wiped the room, so the first
    // phone to join got "No room with that code".
    const validated = validateSnapshot({ ...row, v: 1 }, { minSeats: 0 })
    if (!validated) {
      await this.ctx.storage.deleteAll()
      this.room = null
      // a quarantined row must not keep its code claimed forever
      if (typeof row.code === 'string') await this.releaseCode(row.code)
      return
    }
    const room: Room = {
      code: row.code,
      hostToken: row.hostToken,
      hostPlayerId: row.hostPlayerId,
      turnTimeoutMs: row.turnTimeoutMs,
      roundsCap: row.roundsCap,
      state: null,
      hostSockets: new Set(),
      players: [],
      lastActive: row.lastActive,
      timer: null,
      timerKey: row.timerKey,
      watchdogBusy: false,
      graceTimer: null,
      graceKey: row.graceKey,
    }
    // restoreRoomFromSnapshot works through the host's ports (tokens
    // re-key) — but it is the IMPORT path by shape, and it deliberately
    // drops everything live: the validator rebuilds the state with the
    // deadline fields nulled and the restore nulls both fuse keys
    // ("imports are not hibernation wakes"). A wake is NOT an import:
    // the v:2 extras return AFTER the restore, from the row — the fuse
    // keys, the live absolute deadline (a wake resumes the in-flight
    // clock; a stale one is neutralized by the alarm's key guard and
    // fireDeadline's stale-key guard), and the per-seat disconnect
    // times (F2, in full).
    restoreRoomFromSnapshot(room, validated, this.host)
    room.timerKey = row.timerKey
    room.graceKey = row.graceKey
    if (room.state && row.deadline != null && row.timerKey != null) {
      room.state.deadline = row.deadline
      room.state.deadlineFor = row.deadlineFor
    }
    const disconnected = row.disconnectedAt ?? []
    room.players.forEach((p, i) => {
      const d = disconnected[i]
      p.disconnectedAt = typeof d === 'number' ? d : null
    })
    this.room = room
    // Re-derive the live-socket views of membership: hostSockets and
    // seat socketIds come from the attachments (F2: only the disconnect
    // times persist — the socket identities are re-derived).
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attOf(ws)
      if (att.code !== room.code) continue
      // hostSockets holds the TV hosts ONLY (Node parity: a mirror is on
      // the host channel but never in hostSockets). Adding watchers here
      // gave every mirror screen host powers after a wake: start,
      // settings, god, reset.
      if (att.role === 'host') room.hostSockets.add(att.sid)
      if (att.role === 'player' && att.playerId) {
        const e = room.players.find((p) => p.meta.id === att.playerId)
        if (e) e.socketId = att.sid
      }
    }
  }

  // ── The alarm: min(deadline, grace, expiry), re-derivable ──

  private graceDueAt(): number | null {
    const key = this.room?.graceKey
    if (!key) return null
    const at = Number(key.split(':')[3])
    return Number.isFinite(at) ? at : null
  }

  private expiryAt(): number | null {
    const room = this.room
    if (!room) return null
    // A socket still attached keeps the room alive (the ruling; the CF
    // wrinkle is that edge-answered pings produce zero lastActive
    // refresh — socket-attached rooms skip the TTL entirely, and any
    // real event refreshes lastActive in the dispatch).
    if (this.ctx.getWebSockets().length > 0) return null
    const emptyJunk = room.players.length === 0 && !room.state
    return room.lastActive + (emptyJunk ? EMPTY_ROOM_TTL_MS : ROOM_TTL_MS)
  }

  private rearm(): void {
    const s = this.room?.state
    let at: number | null = null
    if (s?.deadline != null && s.deadline > 0) at = s.deadline
    const grace = this.graceDueAt()
    if (grace != null) at = at == null ? grace : Math.min(at, grace)
    const exp = this.expiryAt()
    if (exp != null) at = at == null ? exp : Math.min(at, exp)
    if (at === this.lastAlarmAt && !this.alarmWriteFailed) return // setAlarm writes a row — only on real change (or after a failed write)
    // The memo commits SYNCHRONOUSLY (deliberate): restoreRoomFromSnapshot
    // disarms through this port mid-restore — an async memo made the
    // constructor's re-arm racy (the eviction diag caught the alarm lost).
    // Quota-death retry (the game council's finding) rides the failure
    // flag instead: a rejected write leaves alarmWriteFailed set, and the
    // next rearm re-attempts even when the memo says "unchanged".
    this.alarmWriteFailed = false
    this.lastAlarmAt = at
    const write = at == null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at)
    void write.then(
      () => {
        this.alarmWriteFailed = false
      },
      () => {
        this.alarmWriteFailed = true
      },
    )
  }

  async alarm(): Promise<void> {
    const now = Date.now()
    const room = this.room
    if (!room) return
    const s = room.state

    // 1. The decision fuse (deadline-first on exact ties, the pinned
    //    order): re-derive the ClockedDecision from the state so a
    //    hibernation-wake alarm carries the same semantics the runtime
    //    armed. The stale-key guard lives in fireDeadline.
    if (s && s.deadline != null && s.deadline > 0 && now >= s.deadline) {
      const decision = blockingDecision(s)
      if (decision != null && room.timerKey === decision.key) {
        const clocked: ClockedDecision = { key: room.timerKey, playerId: decision.playerId }
        fireDeadline(room, this.host, clocked)
      } else {
        // stale deadline on the state — clear it, the next broadcast
        // re-arms whatever the state waits on now
        room.timerKey = null
        s.deadline = null
        s.deadlineFor = null
      }
    }

    // 2. The auction grace fuse: due when the persisted key's moment has
    //    passed and a seat still qualifies (one-shot; the fire body
    //    nulls the key and the commit re-arms whatever comes next).
    const grace = this.graceDueAt()
    if (grace != null && now >= grace && room.state != null && auctionGraceActions(room).length > 0) {
      fireAuctionGrace(room, this.host)
    }

    // 3. Expiry: the sweep rules (socket-attached rooms never get here
    //    — their alarm carries no expiry target).
    const exp = this.expiryAt()
    if (exp != null && now >= exp) {
      await this.expire()
      return
    }

    this.rearm()
  }

  private async expire(): Promise<void> {
    // Emits BEFORE the storage wipe (the reset ordering rule), then
    // release the code so the gateway can mint it again.
    this.sendAll('room:closed', {})
    const sockets = this.ctx.getWebSockets()
    for (const ws of sockets) ws.close(1000, 'expired')
    const code = this.room?.code
    this.room = null
    await this.ctx.storage.deleteAll()
    this.lastAlarmAt = null
    if (code) await this.releaseCode(code)
  }

  private async releaseCode(code: string): Promise<void> {
    try {
      await this.env.CODES.get(this.env.CODES.idFromName('codes')).fetch('https://codes/release', {
        method: 'POST',
        body: JSON.stringify({ code }),
      })
    } catch {
      /* the mint's INSERT OR IGNORE makes a stale live code harmless */
    }
  }

  // ── The reset: a cross-DO handoff (council finding F10) ──
  // The new code names a DIFFERENT DO: mint it (gateway-owned
  // uniqueness), initialize it, THEN tell every screen where the party
  // went — the emits ride before this DO wipes itself, and a mint/init
  // failure acks {ok:false} with nothing torn down.
  private async doReset(att: Att, ack: (res: unknown) => void): Promise<void> {
    const old = this.room
    if (!old) return ack({ ok: false, error: 'Room not found' })
    if (old.state) return ack({ ok: false, error: 'The game already started' })
    const isTvHost = old.hostSockets.has(att.sid)
    const ownSeat = old.players.find((e) => e.meta.id === att.playerId && e.socketId === att.sid)
    const isPartyHost = att.role === 'player' && ownSeat != null && att.playerId === old.hostPlayerId
    if (!isTvHost && !isPartyHost) {
      return ack({ ok: false, error: att.role === 'player' ? 'Only the party host can do that' : 'Hosts only' })
    }

    // mint + init the fresh room first — a failure here strands nobody
    let next: { code: string; hostToken: string } | null = null
    try {
      next = await this.mintAndInit(old.turnTimeoutMs, old.roundsCap)
    } catch (e) {
      console.error(`[reset] room ${old.code}: mint/init failed:`, e)
    }
    if (!next) return ack({ ok: false, error: 'Could not start a fresh room — try again' })
    const urls = this.joinUrls(next.code)

    // TVs follow via room:moved (hostToken included — the initiator
    // gets it via the ack); phones are evacuated with the new code so
    // the join form prefills. The fresh room keeps the timer/cap
    // preferences (they ride the mint). Sends first, then the ack, THEN
    // the closes — an ack sent after its own socket began closing never
    // lands.
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attOf(ws)
      if (a.code !== old.code) continue
      if (a.role === 'host' || a.role === 'watcher') {
        // the initiator learns everything via the ack — a second
        // room:moved would race its own re-dial
        if (a.sid !== att.sid) ws.send(evFrame('room:moved', { code: next.code, hostToken: next.hostToken, urls }))
      } else if (a.role === 'player') {
        ws.send(evFrame('room:closed', { code: next.code }))
      }
    }
    ack({ ok: true, code: next.code, hostToken: next.hostToken, urls })
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, 'moved')

    const code = old.code
    this.room = null
    await this.ctx.storage.deleteAll()
    this.lastAlarmAt = null
    await this.releaseCode(code)
  }

  private async mintAndInit(turnTimeoutMs: number, roundsCap: number): Promise<{ code: string; hostToken: string } | null> {
    const codesStub = this.env.CODES.get(this.env.CODES.idFromName('codes'))
    const mintRes = await codesStub.fetch('https://codes/mint', {
      method: 'POST',
      body: JSON.stringify({ turnTimeoutMs, roundsCap }),
    })
    const minted = (await mintRes.json().catch(() => null)) as { ok?: boolean; code?: string } | null
    if (!minted?.ok || !minted.code) return null
    const stub = this.env.ROOMS.get(this.env.ROOMS.idFromName(minted.code))
    // the fresh room KEEPS the timer/cap preferences — they ride the
    // init (matching the Node adapter's resetRoom: "preferences, not
    // part of the mess being reset")
    const initRes = await stub.fetch('https://room/init', {
      method: 'POST',
      body: JSON.stringify({ code: minted.code, turnTimeoutMs, roundsCap }),
    })
    const init = (await initRes.json().catch(() => null)) as { ok?: boolean; hostToken?: string } | null
    if (!init?.ok || !init.hostToken) return null
    return { code: minted.code, hostToken: init.hostToken }
  }

  // ── WebSocket lifecycle (the Hibernation API) ──

  async webSocketMessage(ws: WebSocket, raw: ArrayBuffer | string): Promise<void> {
    const att = this.attOf(ws)
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
    const conn = this.toConn(ws, att)
    const handlers = makeHandlers(this.host, conn, att, (code: string) => this.joinUrls(code), { create: false })
    // The DO's reset is the cross-DO handoff, not the Node-shaped
    // resetRoom the shared table carries.
    handlers.set('room:reset', (_raw: unknown, ack?: (res: unknown) => void) => {
      void this.doReset(att, (res) => ack?.(res))
    })
    dispatchFrame(this.host, handlers, att, att.sid, att.bucket, text, {
      ack: (id, res) => {
        if (id === -1 && res === 'pong') ws.send('pong')
        else ws.send(ackFrame(id, res))
      },
      cut: () => ws.close(1008, 'slow down'),
      bad: (code, reason) => ws.close(code, reason),
    })
    // The attachment IS the persisted socket state — re-serialize after
    // every message (identity + rate bucket mutations). ALL sockets, not
    // just the sender: a join/kick/rejoin also rewrites OTHER sockets'
    // identities (the stale-socket clear, the kicked phone).
    this.flushAtts()
    // Any real event keeps the room alive and re-derives the alarm
    // (alarm wakes never touch lastActive — they route here, not there).
    this.rearm()
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = this.attOf(ws)
    // The closing socket can still be listed by getWebSockets() while
    // this handler runs: strip its channel identity (a COPY keeps the
    // seat bookkeeping below) so the broadcast skips it. The stripped
    // entry stays cached (a later attOf must not resurrect the stored
    // identity); flushAtts drops it once the socket is no longer listed.
    const closing = { ...att }
    att.code = undefined
    att.role = undefined
    att.playerId = undefined
    try {
      ws.serializeAttachment(att)
    } catch {
      /* already closed: the cache entry alone keeps it stripped */
    }
    const room = this.room
    if (!room || closing.code !== room.code) return
    if (closing.role === 'host') room.hostSockets.delete(closing.sid)
    if (closing.role === 'player' && closing.playerId) {
      const e = room.players.find((x) => x.meta.id === closing.playerId)
      // Only the player's CURRENT connection counts: a stale socket
      // dying late must not touch the seat or steal the crown.
      const wasCurrent = e != null && e.socketId === closing.sid
      if (wasCurrent) {
        e.socketId = null
        e.disconnectedAt = Date.now()
      }
      if (wasCurrent && closing.playerId === room.hostPlayerId) promoteHostOnDisconnect(room)
    }
    broadcast(room, this.host)
    this.rearm()
  }
}
