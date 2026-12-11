// ── The Node adapter: ws-envelope wiring + the host's ports ──
// attach() is the composition point: it builds the RoomHost — the
// channel-backed Hub, the Map-backed Registry and Tokens, the fs Store
// (node-store.ts) and the two-setTimeout Clock — boots the snapshot
// restore, then upgrades /ws connections and speaks the JSON envelope
// (src/client/link.ts is the mirror): per-socket rate limiting, the
// safe() registrar, the event surface (lobby lifecycle lives in
// lobby.ts, the god console in god.ts, the game-action ingress below),
// the disconnect bookkeeping and the idle-room cleanup.
//
// Transport notes (the socket.io departure):
//   - The server protocol-pings every 30s and terminates unanswered
//     sockets, which is what fires the 'close' event the disconnect
//     bookkeeping (and the crown handover) rides on.
//   - The client's text "ping" is answered "pong" BEFORE the rate
//     bucket and the lastActive touch — a keepalive is not activity.
//   - Inbound frames are capped and shape-checked like every other
//     untrusted input; a bad frame closes the socket (1003), matching
//     the malformed-suite's posture of never letting garbage in.
//
// A Durable Object adapter implements the same four ports (hibernatable
// WebSockets, the room itself as the registry, SQLite rows, one
// multiplexed alarm) and reuses every handler body unchanged.

import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { validAction } from '../shared/validate.js'
import {
  EMPTY_ROOM_TTL_MS,
  hostRoom,
  playerRoom,
  RATE_CAPACITY,
  RATE_EXHAUSTION_MS,
  RATE_REFILL_PER_SEC,
  ROOM_TTL_MS,
  isCurrentConnection,
  promoteHostOnDisconnect,
  type Room,
  type SocketData,
  safe,
} from './core.js'
import type { Clock, ClockedDecision, Conn, Hub, Registry, RoomHost, Store, Tokens } from './ports.js'
import { broadcast, commit, fireAuctionGrace, fireDeadline } from './clock.js'
import { flushSnapshots, loadSnapshots, makeNodeStore, setSnapDir } from './node-store.js'
import {
  applySettings,
  createRoom,
  handOver,
  hostJoin,
  joinRoom,
  kickFromLobby,
  leaveRoom,
  renameSelf,
  resetRoom,
  setColor,
  setPiece,
  startGame,
  watchRoom,
  rejoinRoom,
} from './lobby.js'
import { handleGodCommand } from './god.js'

// The party-key gate for the WS upgrade (the io.use gate's successor).
// index.ts owns the key logic; the adapter only applies it.
export interface WsGate {
  // True if the upgrade request may proceed (query key / cookie /
  // bearer credentials already checked by the caller).
  check(req: IncomingMessage): boolean
  // The real client address for AUTHFAIL logging.
  ip(req: IncomingMessage): string
}

// ── The envelope (src/client/link.ts is the client half) ──
// The frame cap sits ABOVE the server's own rejection horizon, never
// below it: a hostile-but-plausible payload (the malformed suite's 5000
// seats, a 10k-row ledger) must reach validateSnapshot and earn its
// {ok:false} ack like it always did — the cap exists only to stop
// absurd frames from ever hitting the parser, and closes with 1009
// (message too big). Malformed JSON closes with 1003 (protocol error).
const MAX_FRAME = 1024 * 1024
const MAX_EVENT = 64

interface ReqFrame {
  id: number
  ev: string
  data: unknown
}

function parseFrame(raw: string): ReqFrame | null {
  if (raw.length > MAX_FRAME) return null
  let m: unknown
  try {
    m = JSON.parse(raw)
  } catch {
    return null
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null
  const f = m as { t?: unknown; id?: unknown; ev?: unknown }
  if (f.t !== 'req' || typeof f.id !== 'number' || !Number.isInteger(f.id) || f.id < 0) return null
  if (typeof f.ev !== 'string' || f.ev.length === 0 || f.ev.length > MAX_EVENT) return null
  return { id: f.id, ev: f.ev, data: (m as { data?: unknown }).data }
}

function evFrame(ev: string, data: unknown): string {
  return JSON.stringify({ t: 'ev', ev, data })
}

function ackFrame(id: number, res: unknown): string {
  return JSON.stringify({ t: 'ack', id, res })
}

// ── Idle-room cleanup so a night of partying doesn't leak memory. Empty
// rooms die fast (10 min) as long as no TV is watching them; real rooms
// keep the 3-hour TTL measured from the last HUMAN action. A TV that is
// still attached keeps its room alive forever (its heartbeat events
// touch lastActive; and even a quiet TV holds hostSockets non-empty —
// the sweep never takes a room somebody is watching). Exported so the
// clock checks can pin both rules with fake timestamps.
export function sweepIdleRooms(host: RoomHost): void {
  const now = Date.now()
  for (const [code, room] of host.registry.entries()) {
    const emptyJunk = room.hostSockets.size === 0 && room.players.length === 0 && !room.state
    const expired = now - room.lastActive > (emptyJunk ? EMPTY_ROOM_TTL_MS : ROOM_TTL_MS)
    if (expired && room.hostSockets.size === 0) {
      // The room's timers must die with the room: a fuse left armed on a
      // deleted Room fires later against state nobody can reach, holding
      // the object (and its snapshot) alive from beyond the grave. The
      // fields are nulled too, so the room object reflects "no fuse" —
      // and the clock checks can assert the clear on the swept rooms.
      if (room.timer) clearTimeout(room.timer)
      room.timer = null
      if (room.graceTimer) clearTimeout(room.graceTimer)
      room.graceTimer = null
      host.registry.delete(code)
      host.tokens.dropRoom(code)
      host.store.forget(code)
    }
  }
}

export function attach(
  server: HttpServer,
  getJoinUrls: (code: string) => string[],
  snapshotDir = 'snapshots',
  gate?: WsGate,
): void {
  // ── The host's ports (ports.ts defines the seams) ──
  const roomMap = new Map<string, Room>()
  const registry: Registry = {
    get: (code) => roomMap.get(code),
    set: (room) => {
      roomMap.set(room.code, room)
    },
    delete: (code) => {
      roomMap.delete(code)
    },
    has: (code) => roomMap.has(code),
    get size() {
      return roomMap.size
    },
    entries: () => roomMap.entries(),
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

  // The Hub's channel book: socket.io rooms became an explicit
  // Map<channel, Set<sid>> plus the per-connection channel set for O(1)
  // disconnect cleanup.
  const channels = new Map<string, Set<string>>()
  const conns = new Map<string, { conn: Conn; socket: WebSocket; channels: Set<string> }>()

  const store = makeNodeStore(registry)
  setSnapDir(snapshotDir)

  // The two fuses as they run on Node: one real timer each, exactly the
  // clear-and-re-arm shape clock.ts had before the port split. `host` is
  // assigned immediately below; a fuse can only fire once attach() has
  // registered handlers, so the late binding is safe by construction.
  let host!: RoomHost
  const clock: Clock = {
    armDeadline: (room, decision: ClockedDecision, at) => {
      if (room.timer) clearTimeout(room.timer)
      room.timer = setTimeout(() => fireDeadline(room, host, decision), Math.max(0, at - Date.now()))
    },
    disarmDeadline: (room) => {
      if (room.timer) clearTimeout(room.timer)
      room.timer = null
    },
    armGrace: (room, at) => {
      if (room.graceTimer) clearTimeout(room.graceTimer)
      room.graceTimer = setTimeout(() => fireAuctionGrace(room, host), Math.max(0, at - Date.now()))
    },
    disarmGrace: (room) => {
      if (room.graceTimer) clearTimeout(room.graceTimer)
      room.graceTimer = null
    },
  }

  host = { hub: hub(), registry, tokens, store, clock }
  loadSnapshots(host)

  function hub(): Hub {
    return {
      toHosts: (code, ev, data) => {
        const frame = evFrame(ev, data)
        for (const sid of channels.get(hostRoom(code)) ?? []) conns.get(sid)?.socket.send(frame)
      },
      toPlayer: (code, pid, ev, data) => {
        const frame = evFrame(ev, data)
        for (const sid of channels.get(playerRoom(code, pid)) ?? []) conns.get(sid)?.socket.send(frame)
      },
      getConn: (sid) => conns.get(sid)?.conn,
      hostChannel: (code) => {
        const out: Conn[] = []
        for (const sid of channels.get(hostRoom(code)) ?? []) {
          const c = conns.get(sid)
          if (c) out.push(c.conn)
        }
        return out
      },
    }
  }

  // ── The WebSocket server: upgrades /ws, gated like every route ──
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket: Duplex, head) => {
    const path = (req.url ?? '').split('?')[0]
    if (path !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }
    if (gate && !gate.check(req)) {
      console.log(`AUTHFAIL ip=${gate.ip(req)} path=/ws`)
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })

  // Server heartbeat: protocol-level pings every 30s; a socket that
  // missed two rounds is terminated, which fires the close event the
  // disconnect bookkeeping (and the crown handover) rides on. Browsers
  // answer protocol pings automatically — no client code involved.
  wss.on('connection', (ws: WebSocket) => {
    ;(ws as { isAlive?: boolean }).isAlive = true
    ws.on('pong', () => {
      ;(ws as { isAlive?: boolean }).isAlive = true
    })
  })
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const tagged = ws as { isAlive?: boolean }
      if (!tagged.isAlive) {
        ws.terminate()
        continue
      }
      tagged.isAlive = false
      ws.ping()
    }
  }, 30_000)
  heartbeat.unref?.()

  wss.on('connection', (socket: WebSocket) => {
    const sid = crypto.randomUUID()
    const data = {} as SocketData
    // The Conn the runtime sees: membership is the channels map, sends
    // are envelope frames.
    const conn: Conn = {
      id: sid,
      data,
      emit: (ev, payload) => {
        socket.send(evFrame(ev, payload))
      },
      join: (room) => {
        let set = channels.get(room)
        if (!set) {
          set = new Set()
          channels.set(room, set)
        }
        set.add(sid)
        connChannels.add(room)
      },
      leave: (room) => {
        channels.get(room)?.delete(sid)
        connChannels.delete(room)
      },
    }
    const connChannels = new Set<string>()
    conns.set(sid, { conn, socket, channels: connChannels })

    // Register a handler that can never take the process down: safe() turns
    // any throw into a logged error plus a {ok:false} ack. The ack is the
    // frame id the request carried — every event is (payload, ack).
    //
    // Every inbound event first passes this socket's token bucket
    // (capacity 30, refill 10/s). Over-limit events are dropped with an
    // error ack — never silently — and logged with room + socket id; only
    // sustained exhaustion (bucket continuously empty ≥10s) disconnects
    // the socket, which is auto-rejoinable: the seat waits.
    const bucket = { tokens: RATE_CAPACITY, at: Date.now(), emptySince: null as number | null, dropped: 0 }
    const rateTake = (ack?: (res: unknown) => void): boolean => {
      const now = Date.now()
      bucket.tokens = Math.min(RATE_CAPACITY, bucket.tokens + ((now - bucket.at) / 1000) * RATE_REFILL_PER_SEC)
      bucket.at = now
      if (bucket.tokens < 1) {
        if (bucket.emptySince == null) bucket.emptySince = now
        if (now - bucket.emptySince >= RATE_EXHAUSTION_MS) {
          console.error(`[rate] room ${data.code ?? '-'} socket ${sid}: sustained exhaustion — disconnecting (${bucket.dropped} dropped)`)
          ack?.({ ok: false, error: 'Slow down — you are sending too fast' })
          socket.terminate()
          return false
        }
        // Never silent to the CLIENT (error ack always goes out), but the
        // journal only sees the first drops and then a heartbeat — a flood
        // must not turn the log into its second victim.
        bucket.dropped++
        if (bucket.dropped <= 5 || bucket.dropped % 100 === 0) {
          console.error(`[rate] room ${data.code ?? '-'} socket ${sid}: event dropped (rate limit) (${bucket.dropped})`)
        }
        ack?.({ ok: false, error: 'Slow down — you are sending too fast' })
        return false
      }
      bucket.tokens -= 1
      // Only a serve from a mostly-refilled bucket clears the exhaustion
      // clock — the client genuinely stopped hammering. A lucky 1-token
      // refill mid-flood (batched arrivals) must never reset it.
      if (bucket.tokens >= RATE_CAPACITY / 2) {
        bucket.emptySince = null
        bucket.dropped = 0
      }
      return true
    }
    const on = (ev: string, handler: (raw: unknown, ack?: (res: unknown) => void) => void): void => {
      handlers.set(ev, handler)
    }
    const handlers = new Map<string, (raw: unknown, ack?: (res: unknown) => void) => void>()

    // The lastActive touch: any inbound event from a socket bound to a
    // room marks that room alive (the onAny equivalent — a keepalive
    // ping is not an event and never touches it).
    socket.on('message', (raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString()
      if (text === 'ping') {
        socket.send('pong')
        return
      }
      const frame = parseFrame(text)
      if (!frame) {
        socket.close(text.length > MAX_FRAME ? 1009 : 1003, text.length > MAX_FRAME ? 'too big' : 'bad frame')
        return
      }
      const ack = (res: unknown): void => {
        socket.send(ackFrame(frame.id, res))
      }
      const room = data.code ? registry.get(data.code) : undefined
      if (room) room.lastActive = Date.now()
      if (!rateTake(ack)) return
      const handler = handlers.get(frame.ev)
      // An unknown event is dropped silently, exactly as socket.io did —
      // the suites pin that posture and no ack exists to answer it.
      // ONE deliberate deviation from byte-parity (recorded per the
      // workflow's step 6): the rate token is taken BEFORE the handler
      // lookup, so junk-event floods now trip the bucket — under
      // socket.io unknown events never reached the per-event wrapper
      // and were free. Strictly safer on a public instance; no real
      // client emits unknown events.
      if (!handler) return
      safe(frame.ev, ack, () => handler(frame.data, ack))
    })

    // ── TV ──
    on('room:create', (_raw: unknown, ack?: (res: unknown) => void) => createRoom(host, conn, data, ack, getJoinUrls))
    on('room:hostJoin', (raw: unknown, ack?: (res: unknown) => void) => hostJoin(host, conn, data, raw, ack, getJoinUrls))
    on('room:watch', (raw: unknown, ack?: (res: unknown) => void) => watchRoom(host, conn, data, raw, ack, getJoinUrls))

    // ── Phones ──
    on('room:join', (raw: unknown, ack?: (res: unknown) => void) => joinRoom(host, conn, data, raw, ack))
    on('room:rejoin', (raw: unknown, ack?: (res: unknown) => void) => rejoinRoom(host, conn, data, raw, ack))
    on('room:leave', (_raw: unknown, ack?: (res: unknown) => void) => leaveRoom(host, conn, data, ack))
    on('room:setPiece', (raw: unknown, ack?: (res: unknown) => void) => setPiece(host, conn, data, raw, ack))
    on('room:setColor', (raw: unknown, ack?: (res: unknown) => void) => setColor(host, conn, data, raw, ack))
    on('room:rename', (raw: unknown, ack?: (res: unknown) => void) => renameSelf(host, conn, data, raw, ack))
    on('room:kick', (raw: unknown, ack?: (res: unknown) => void) => kickFromLobby(host, conn, data, raw, ack))

    // ── Party host powers ──
    on('game:handOver', (raw: unknown, ack?: (res: unknown) => void) => handOver(host, conn, data, raw, ack))
    on('room:reset', (_raw: unknown, ack?: (res: unknown) => void) => resetRoom(host, conn, data, ack, getJoinUrls))

    // ── Game flow ──
    on('game:start', (_raw: unknown, ack?: (res: unknown) => void) => startGame(host, conn, data, ack))

    on('game:action', (raw: unknown, ack?: (res: unknown) => void) => {
      // The engine is I/O-free and trusts its inputs; the boundary check
      // here is what makes that safe. Nothing malformed reaches applyAction.
      const action = validAction(raw)
      if (!action) return ack?.({ ok: false, error: 'Malformed action' })
      const room = data.code ? registry.get(data.code) : undefined
      if (!room?.state) return ack?.({ ok: false, error: 'No game running' })
      if (!isCurrentConnection(room, data, sid) || !data.playerId) {
        return ack?.({ ok: false, error: 'Players only' })
      }

      // Clone, apply, and only commit on success — a failed action never
      // leaves half-applied state behind. The gate asks the engine's own
      // allowed list BEFORE any clone (an illegal socket action costs no
      // state copy); the reducer still enforces legality behind it, so the
      // phone sees byte-identical rejections either way.
      room.lastActive = Date.now()
      const res = commit(room, host, data.playerId, action, { gate: true })
      if (!res.ok) return ack?.({ ok: false, error: res.error })

      ack?.({ ok: true })
    })

    // ── Host lobby settings ──
    on('room:settings', (raw: unknown, ack?: (res: unknown) => void) => applySettings(host, conn, data, raw, ack))

    // ── God console (TV hosts only) ──
    on('god:command', (raw: unknown, ack?: (res: unknown) => void) => handleGodCommand(host, conn, data, raw, ack))

    socket.on('close', () => {
      safe('disconnect', undefined, () => {
        // membership dies with the socket
        for (const ch of connChannels) channels.get(ch)?.delete(sid)
        connChannels.clear()
        conns.delete(sid)
        const room = data.code ? registry.get(data.code) : undefined
        if (!room) return
        if (data.role === 'host') room.hostSockets.delete(sid)
        if (data.role === 'player') {
          const e = room.players.find((x) => x.meta.id === data.playerId)
          // Only the player's CURRENT connection counts: a stale socket
          // dying long after the phone already reconnected (the heartbeat
          // terminates it ≤60s later) must not touch the seat or steal
          // the crown.
          const wasCurrent = e != null && e.socketId === sid
          if (wasCurrent) {
            e.socketId = null
            e.disconnectedAt = Date.now()
          }
          // The party crown never goes dark: hand it down the queue.
          if (wasCurrent && data.playerId === room.hostPlayerId) promoteHostOnDisconnect(room)
        }
        broadcast(room, host)
      })
    })
  })

  // Idle-room cleanup so a night of partying doesn't leak memory. Empty
  // rooms die fast (10 min) as long as no TV is watching them; real rooms
  // keep the 3-hour TTL measured from the last HUMAN action.
  setInterval(() => {
    safe('idle-room cleanup', undefined, () => sweepIdleRooms(host))
  }, 5 * 60 * 1000).unref?.()
}

export { flushSnapshots }
