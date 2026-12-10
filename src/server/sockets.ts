// ── The Node adapter: socket wiring + the host's ports ──
// attach() is the composition point: it builds the RoomHost — the
// socket.io-backed Hub, the Map-backed Registry and Tokens, the fs Store
// (node-store.ts) and the two-setTimeout Clock — then boots the snapshot
// restore and registers the one connection handler: per-socket rate
// limiting, the safe() registrar, the event surface (lobby lifecycle
// lives in lobby.ts, the god console in god.ts, the game-action ingress
// below), the disconnect bookkeeping and the idle-room cleanup.
//
// A Durable Object adapter implements the same four ports (hibernatable
// WebSockets, the room itself as the registry, SQLite rows, one
// multiplexed alarm) and reuses every handler body unchanged.

import type { Server as IOServer, Socket } from 'socket.io'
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
import type { Clock, ClockedDecision, Conn, Hub, Registry, RoomHost, Tokens } from './ports.js'
import { broadcast, fireAuctionGrace, fireDeadline, commit } from './clock.js'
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

// socket.io's Socket wrapped in the transport-neutral Conn shape. The
// data object is the socket's own (mutations to its fields propagate);
// join/leave discard socket.io's chainable return.
function toConn(s: Socket): Conn {
  return {
    id: s.id,
    data: s.data as SocketData,
    emit: (ev, data) => {
      s.emit(ev, data)
    },
    join: (room) => {
      void s.join(room)
    },
    leave: (room) => {
      void s.leave(room)
    },
  }
}

// Idle-room cleanup so a night of partying doesn't leak memory. Empty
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

export function attach(io: IOServer, getJoinUrls: (code: string) => string[], snapshotDir = 'snapshots'): void {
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

  const hub: Hub = {
    toHosts: (code, ev, data) => {
      io.to(hostRoom(code)).emit(ev, data)
    },
    toPlayer: (code, pid, ev, data) => {
      io.to(playerRoom(code, pid)).emit(ev, data)
    },
    getConn: (sid) => {
      const s = io.sockets.sockets.get(sid)
      return s ? toConn(s) : undefined
    },
    hostChannel: (code) => {
      const ids = io.sockets.adapter.rooms.get(hostRoom(code)) ?? new Set<string>()
      const out: Conn[] = []
      for (const sid of ids) {
        const s = io.sockets.sockets.get(sid)
        if (s) out.push(toConn(s))
      }
      return out
    },
  }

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

  host = { hub, registry, tokens, store, clock }
  loadSnapshots(host)

  io.on('connection', (socket: Socket) => {
    const conn = toConn(socket)
    const data = socket.data as SocketData
    socket.onAny(() => {
      const room = data.code ? registry.get(data.code) : undefined
      if (room) room.lastActive = Date.now()
    })

    // Register a handler that can never take the process down: safe() turns
    // any throw into a logged error plus a {ok:false} ack. The ack is
    // whichever argument arrived as a function — most events are
    // (payload, ack), a few are (ack) only.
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
          console.error(`[rate] room ${data.code ?? '-'} socket ${socket.id}: sustained exhaustion — disconnecting (${bucket.dropped} dropped)`)
          ack?.({ ok: false, error: 'Slow down — you are sending too fast' })
          socket.disconnect(true)
          return false
        }
        // Never silent to the CLIENT (error ack always goes out), but the
        // journal only sees the first drops and then a heartbeat — a flood
        // must not turn the log into its second victim.
        bucket.dropped++
        if (bucket.dropped <= 5 || bucket.dropped % 100 === 0) {
          console.error(`[rate] room ${data.code ?? '-'} socket ${socket.id}: event dropped (rate limit) (${bucket.dropped})`)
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
      socket.on(ev, (...args: unknown[]) => {
        const ack = args.find((a): a is (res: unknown) => void => typeof a === 'function')
        if (!rateTake(ack)) return
        safe(ev, ack, () => handler(args[0], ack))
      })
    }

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
      if (!isCurrentConnection(room, data, socket.id) || !data.playerId) {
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

    socket.on('disconnect', () => {
      safe('disconnect', undefined, () => {
        const room = data.code ? registry.get(data.code) : undefined
        if (!room) return
        if (data.role === 'host') room.hostSockets.delete(socket.id)
        if (data.role === 'player') {
          const e = room.players.find((x) => x.meta.id === data.playerId)
          // Only the player's CURRENT connection counts: a stale socket
          // dying long after the phone already reconnected (socket.io
          // notices ~45s later) must not touch the seat or steal the crown.
          const wasCurrent = e != null && e.socketId === socket.id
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
