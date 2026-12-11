// ── The runtime ports ──
// The seams every room-logic module flows through, so the same engine
// layer can run unchanged on two hosts:
//   - the Node adapter (ws-envelope sockets + fs snapshots + two
//     setTimeout fuses)
//   - a future Durable Object adapter (hibernatable WebSockets + SQLite
//     rows + one multiplexed alarm)
//
// Nothing here may hold module-level mutable state: multiple room
// instances can share one isolate, so per-room state lives on Room and
// per-host state lives in the adapter implementations of these ports.
// The one deliberately-kept exception: the adapter modules themselves
// (sockets.ts on Node) own their single-process context.

import type { Action, GameState } from '../shared/types.js'
import type { Result } from '../shared/engine.js'
import type { Room, SocketData } from './core.js'

// What the lobby/clock/god layers need from a connection. socket.io's
// Socket satisfies this structurally; a Durable Object WebSocket pairs
// with its role attachment to satisfy it too.
export interface Conn {
  readonly id: string
  data: SocketData
  emit(ev: string, data?: unknown): void
  join(room: string): void
  leave(room: string): void
}

// ── Hub: the send surface (replaces io.to(room).emit + io.sockets.sockets.get) ──
export interface Hub {
  // The TV + every mirror screen for a room (socket.io's h:<code> channel).
  toHosts(code: string, ev: string, data: unknown): void
  // One seat's phone channel (socket.io's p:<code>:<pid> room).
  toPlayer(code: string, pid: string, ev: string, data: unknown): void
  // A connection by id — the stale-socket identity clears and the kick
  // paths. undefined when the socket is already gone.
  getConn(sid: string): Conn | undefined
  // Every connection still on a room's host channel (mirrors included) —
  // the lobby-reset watcher sweep.
  hostChannel(code: string): Iterable<Conn>
}

// ── Registry: the room lookup (a Map on Node; the room itself on a DO) ──
export interface Registry {
  get(code: string): Room | undefined
  // Register a room under its own code.
  set(room: Room): void
  delete(code: string): void
  has(code: string): boolean
  readonly size: number
  entries(): IterableIterator<[string, Room]>
}

// ── Tokens: the rejoin index over seats (a Map on Node; a <=8-player
// scan on a DO — the seats themselves are the source of truth) ──
export interface Tokens {
  find(token: string): { code: string; playerId: string } | undefined
  set(token: string, ref: { code: string; playerId: string }): void
  drop(token: string): void
  dropRoom(code: string): void
}

// ── Store: persistence (batched fs snapshots on Node; SQLite rows on a DO) ──
export interface Store {
  // Mark a room dirty; the implementation coalesces writes.
  save(room: Room): void
  // The room is dissolving: forget it AND drop its persisted record, in
  // that order — a pending coalesced save must not resurrect it.
  forget(code: string): void
}

// ── Clock: the two fuses (two setTimeouts on Node; one multiplexed
// alarm on a DO). The RUNTIME owns the dedup keys and the fire bodies
// (fireDeadline / fireAuctionGrace in clock.ts); the adapter only
// owns the mechanism, so both hosts share identical semantics. ──
export interface ClockedDecision {
  key: string
  playerId: string | null // null = everyone (auction)
}

export interface Clock {
  // Arm (or re-arm) the decision fuse. The runtime has already set
  // room.timerKey = decision.key; `at` is the wall-clock deadline.
  armDeadline(room: Room, decision: ClockedDecision, at: number): void
  // Nothing is blocking play (or the host disabled the clock): kill it.
  disarmDeadline(room: Room): void
  // Arm (or re-arm) the one-shot auction grace fuse; the runtime has
  // already set room.graceKey.
  armGrace(room: Room, at: number): void
  disarmGrace(room: Room): void
}

// ── The host: one bundle of ports, threaded explicitly everywhere the
// old code reached for module globals (rooms, playerTokens, ioRef). ──
export interface RoomHost {
  hub: Hub
  registry: Registry
  tokens: Tokens
  store: Store
  clock: Clock
}

// The commit-path mutate union (kept here so adapters can type their
// fire bodies without importing clock.ts internals).
export type Mutate = Action | Array<[string, Action]> | ((s: GameState) => Result | void)
