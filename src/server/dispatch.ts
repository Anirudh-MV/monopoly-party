// ── The shared event registrar + envelope dispatch ──
// The event table both adapters serve: Node (sockets.ts) and the
// Durable Object (src/worker/room.ts). Extracted verbatim from the Node
// adapter so the two hosts provably run the same handler bodies — the
// suites green on Node certify the table the DO serves.
//
// The transport dispatch (envelope parse, rate bucket, safe() wrapper)
// is here too; adapters own only the socket mechanics (Node: the ws
// package's message event; the DO: webSocketMessage with the bucket in
// the socket's attachment).

import { validAction } from '../shared/validate.js'
import {
  RATE_CAPACITY,
  RATE_EXHAUSTION_MS,
  RATE_REFILL_PER_SEC,
  isCurrentConnection,
  type Room,
  type SocketData,
  safe,
} from './core.js'
import type { Conn, RoomHost } from './ports.js'
import { commit } from './clock.js'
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

// ── The envelope (src/client/link.ts is the client half) ──
// The frame cap sits ABOVE the server's own rejection horizon, never
// below it: a hostile-but-plausible payload (the malformed suite's 5000
// seats, a 10k-row ledger) must reach validateSnapshot and earn its
// {ok:false} ack like it always did — the cap exists only to stop absurd
// frames from ever hitting the parser, and closes with 1009 (message
// too big). Malformed JSON closes with 1003 (protocol error).
export const MAX_FRAME = 1024 * 1024
const MAX_EVENT = 64

export interface ReqFrame {
  id: number
  ev: string
  data: unknown
}

export function parseFrame(raw: string): ReqFrame | null {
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

export function evFrame(ev: string, data: unknown): string {
  return JSON.stringify({ t: 'ev', ev, data })
}

function ackFrame(id: number, res: unknown): string {
  return JSON.stringify({ t: 'ack', id, res })
}

// ── The per-connection rate bucket (ports-agnostic so the DO can keep
// it in its socket attachment and survive hibernation) ──
export interface RateBucket {
  tokens: number
  at: number
  emptySince: number | null
  dropped: number
}

export function freshBucket(): RateBucket {
  return { tokens: RATE_CAPACITY, at: Date.now(), emptySince: null, dropped: 0 }
}

// One token per event, capacity 30, refill 10/s. Over-limit events are
// dropped with an error ack — never silently — and logged with room +
// socket id; only sustained exhaustion (bucket continuously empty ≥10s)
// disconnects the socket, which is auto-rejoinable: the seat waits.
// Returns 'allow' | 'drop' | 'cut'.
export function rateTake(
  data: SocketData,
  sid: string,
  bucket: RateBucket,
  ack: (res: unknown) => void,
  log = true,
): 'allow' | 'drop' | 'cut' {
  const now = Date.now()
  bucket.tokens = Math.min(RATE_CAPACITY, bucket.tokens + ((now - bucket.at) / 1000) * RATE_REFILL_PER_SEC)
  bucket.at = now
  if (bucket.tokens < 1) {
    if (bucket.emptySince == null) bucket.emptySince = now
    if (now - bucket.emptySince >= RATE_EXHAUSTION_MS) {
      if (log) console.error(`[rate] room ${data.code ?? '-'} socket ${sid}: sustained exhaustion — disconnecting (${bucket.dropped} dropped)`)
      ack({ ok: false, error: 'Slow down — you are sending too fast' })
      return 'cut'
    }
    // Never silent to the CLIENT (error ack always goes out), but the
    // journal only sees the first drops and then a heartbeat — a flood
    // must not turn the log into its second victim.
    bucket.dropped++
    if (log && (bucket.dropped <= 5 || bucket.dropped % 100 === 0)) {
      console.error(`[rate] room ${data.code ?? '-'} socket ${sid}: event dropped (rate limit) (${bucket.dropped})`)
    }
    ack({ ok: false, error: 'Slow down — you are sending too fast' })
    return 'drop'
  }
  bucket.tokens -= 1
  // Only a serve from a mostly-refilled bucket clears the exhaustion
  // clock — the client genuinely stopped hammering. A lucky 1-token
  // refill mid-flood (batched arrivals) must never reset it.
  if (bucket.tokens >= RATE_CAPACITY / 2) {
    bucket.emptySince = null
    bucket.dropped = 0
  }
  return 'allow'
}

type Handler = (raw: unknown, ack?: (res: unknown) => void) => void

// The one event table. `create` is Node-only (a DO's code is minted by
// the gateway before the room exists — POST /api/rooms); the DO's reset
// is its own cross-DO handoff and is registered by the adapter.
export function makeHandlers(
  host: RoomHost,
  conn: Conn,
  data: SocketData,
  getJoinUrls: (code: string) => string[],
  opts: { create?: boolean } = {},
): Map<string, Handler> {
  const handlers = new Map<string, Handler>()
  const on = (ev: string, handler: Handler): void => {
    handlers.set(ev, handler)
  }

  // ── TV ──
  if (opts.create !== false) {
    on('room:create', (_raw: unknown, ack?: (res: unknown) => void) => createRoom(host, conn, data, ack, getJoinUrls))
  }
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
    const room = data.code ? host.registry.get(data.code) : undefined
    if (!room?.state) return ack?.({ ok: false, error: 'No game running' })
    if (!isCurrentConnection(room, data, conn.id) || !data.playerId) {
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

  return handlers
}

// The frame dispatch: keepalive → parse → lastActive touch → rate →
// handler. Adapters feed it their socket mechanics.
export function dispatchFrame(
  host: RoomHost,
  handlers: Map<string, Handler>,
  data: SocketData,
  sid: string,
  bucket: RateBucket,
  text: string,
  out: { ack(id: number, res: unknown): void; cut(): void; bad(code: number, reason: string): void },
): void {
  if (text === 'ping') return out.ack(-1, 'pong') // the adapter sends the raw pong
  const frame = parseFrame(text)
  if (!frame) {
    out.bad(text.length > MAX_FRAME ? 1009 : 1003, text.length > MAX_FRAME ? 'too big' : 'bad frame')
    return
  }
  const ack = (res: unknown): void => {
    out.ack(frame.id, res)
  }
  // The lastActive touch: any inbound event from a socket bound to a
  // room marks that room alive (a keepalive ping is not an event and
  // never touches it).
  const room: Room | undefined = data.code ? host.registry.get(data.code) : undefined
  if (room) room.lastActive = Date.now()
  const verdict = rateTake(data, sid, bucket, ack)
  if (verdict === 'cut') return out.cut()
  if (verdict === 'drop') return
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
}

export { ackFrame }
