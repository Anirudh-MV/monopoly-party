// ── BoundSocket: the room-bound socket surface ──
// The same call shape both clients have always spoken — on(ev, cb),
// emit(ev, data, ack), connected — but the connection dials a ROOM's
// endpoint (/ws/CODE) when the code is known. On the Durable Object
// host the URL IS the room; on the Node host the same URL is accepted
// with the path code ignored and events carrying codes as they always
// have. One client, both hosts.
//
// Permanent subscribers (render reactions, the update pill) register
// once and replay on every dial; per-dial work (join/rejoin/hostJoin)
// rides connectTo's onConnect, which fires on EVERY connect of the
// dial — including Link's automatic reconnects, so a seat reattaches
// after a deploy drop or a Wi-Fi blip exactly like it did under
// socket.io.

import { Link, type LinkSocket } from './link.js'

export const NO_ROOM_CLOSE = 4404 // the DO's unknown-code close
export const PROTOCOL = '1' // the envelope generation this bundle speaks

// Where a room's endpoint lives (the DO host binds the URL to the room;
// the Node host accepts the same shape and ignores the path code). When
// the deployment advertises a dedicated WS host (/api/config's wsHost),
// the clients set it here before their first dial.
let wsHostOverride: string | null = null

export function setWsHost(host: string | null): void {
  wsHostOverride = host && /^[a-z0-9.-]+$/i.test(host) ? host : null
}

export function wsUrl(code: string): string {
  const base = wsHostOverride ? `wss://${wsHostOverride}` : location.origin.replace(/^http/, 'ws')
  return `${base}/ws/${code}?p=${PROTOCOL}`
}

// The browser transport (the DOM WebSocket's on* handler types are
// structurally incompatible with any clean socket interface — one
// controlled cast at the boundary, shared by both clients).
export function makeBrowserSocket(u: string): LinkSocket {
  return new WebSocket(u) as unknown as LinkSocket
}

export interface BoundSocketOptions {
  // Where to dial for a room code.
  url: (code: string) => string
  makeSocket: (u: string) => LinkSocket
  // The DO's unknown-room close, per host policy (the phone clears its
  // stale session; the TV falls back to the start screen).
  onNoRoom?: () => void
}

export class BoundSocket {
  connected = false
  private subs = new Map<string, Set<(d?: unknown) => void>>()
  private link: Link | null = null

  constructor(private opts: BoundSocketOptions) {}

  on<T = unknown>(ev: string, cb: (d: T) => void): void {
    let set = this.subs.get(ev)
    if (!set) {
      set = new Set()
      this.subs.set(ev, set)
    }
    set.add(cb as (d?: unknown) => void)
    this.link?.on(ev, cb as (d?: unknown) => void)
  }

  emit(ev: string, dataOrAck?: unknown, maybeAck?: unknown): void {
    if (!this.link || !this.connected) {
      const ack = typeof dataOrAck === 'function' ? (dataOrAck as (res: unknown) => void) : maybeAck
      if (typeof ack === 'function') ack({ ok: false, error: 'Not connected' })
      return
    }
    this.link.emit(ev, dataOrAck, maybeAck)
  }

  connectTo(code: string, onConnect?: () => void): void {
    this.link?.disconnect()
    const link = (this.link = new Link(() => this.opts.url(code), { makeSocket: this.opts.makeSocket }))
    for (const [ev, set] of this.subs) for (const cb of set) link.on(ev, cb)
    link.on('connect', () => {
      this.connected = true
      onConnect?.()
    })
    link.on('disconnect', (info?: { code?: number }) => {
      this.connected = false
      // The room is gone: stop dialing it. Without this the Link
      // reconnects forever (every phone at a closed/expired room — or a
      // mistyped code — redialed every ~2.5s), and the phones of one
      // party share a NAT IP behind the WS handshake rate limit.
      if (info?.code === NO_ROOM_CLOSE) {
        this.disconnect()
        this.opts.onNoRoom?.()
      }
    })
  }

  disconnect(): void {
    this.link?.disconnect()
    this.link = null
    this.connected = false
  }
}
