// ── The Node adapter: ws-envelope wiring + the host's ports ──
// attach() is the composition point: it builds the RoomHost — the
// channel-backed Hub, the Map-backed Registry and Tokens, the fs Store
// (node-store.ts) and the two-setTimeout Clock — boots the snapshot
// restore, then upgrades /ws connections and speaks the JSON envelope.
// The event table itself lives in dispatch.ts, shared with the Durable
// Object adapter — the suites green here certify the table both hosts
// serve.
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
import {
  EMPTY_ROOM_TTL_MS,
  hostRoom,
  MAX_ROOMS,
  mintRoom,
  playerRoom,
  ROOM_TTL_MS,
  promoteHostOnDisconnect,
  type Room,
  type SocketData,
  safe,
} from './core.js'
import type { Clock, ClockedDecision, Conn, Hub, Registry, RoomHost, Tokens } from './ports.js'
import { broadcast, fireAuctionGrace, fireDeadline } from './clock.js'
import { ackFrame, dispatchFrame, evFrame, freshBucket, makeHandlers, type RateBucket } from './dispatch.js'
import { flushSnapshots, loadSnapshots, makeNodeStore, setSnapDir } from './node-store.js'

// The party-key gate for the WS upgrade (the io.use gate's successor).
// index.ts owns the key logic; the adapter only applies it.
export interface WsGate {
  // True if the upgrade request may proceed (query key / cookie /
  // bearer credentials already checked by the caller).
  check(req: IncomingMessage): boolean
  // The real client address for AUTHFAIL logging.
  ip(req: IncomingMessage): string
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
): { mint: (opts?: { turnTimeoutMs?: number; roundsCap?: number }) => Room | null; lookup: (code: string) => boolean } {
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

  // The HTTP room mint (the express POST /api/rooms route's engine):
  // the same guards createRoom applies — the registry cap and the
  // collision-checked code space — minus the per-socket counters an
  // anonymous HTTP request has no identity for (the PARTY_KEY gate owns
  // abuse on this host).
  const mint = (opts?: { turnTimeoutMs?: number; roundsCap?: number }): Room | null => {
    if (registry.size >= MAX_ROOMS) return null
    const room = mintRoom(opts?.turnTimeoutMs, opts?.roundsCap, (c) => registry.has(c))
    registry.set(room)
    return room
  }
  // The §10 agnostic join's parity question: is a code live (and for
  // which game — always monopoly on this host)?
  const lookup = (code: string): boolean => registry.has(code)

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

  // ── The WebSocket server: upgrades /ws (and /ws/CODE — the code in
  // the path is IGNORED here: events carry the room codes on this host,
  // but the shared client dials the DO-shaped URL everywhere), gated
  // like every route ──
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket: Duplex, head) => {
    const path = (req.url ?? '').split('?')[0]
    if (!/^\/ws(\/[A-Za-z0-9]{1,8})?$/.test(path)) {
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
    // (crypto.randomUUID global: identical values to node:crypto's, and it
// keeps this module loadable inside a Durable Object where node: is off)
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

    const bucket: RateBucket = freshBucket()
    const handlers = makeHandlers(host, conn, data, getJoinUrls)

    socket.on('message', (raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString()
      dispatchFrame(host, handlers, data, sid, bucket, text, {
        ack: (id, res) => {
          // id -1 with 'pong' is the keepalive echo — raw text, per the
          // envelope contract (the DO's edge auto-response matches it).
          if (id === -1 && res === 'pong') socket.send('pong')
          else socket.send(ackFrame(id, res))
        },
        cut: () => socket.terminate(),
        bad: (code, reason) => socket.close(code, reason),
      })
    })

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

  return { mint, lookup }
}

export { flushSnapshots }
