// ── Link: the socket.io-client replacement ──
// A small JSON-envelope client over a plain WebSocket, keeping the call
// surface the app already speaks: on(ev, cb), emit(ev, data?, ack?),
// connected, 'connect' / 'disconnect' events, plus two additions the
// migration needs:
//   - 'update': the server closed with 4426 (protocol too old for it).
//     Reconnecting a protocol-mismatched server is pointless, so the
//     updater gets poked DIRECTLY (the pill must land even though
//     'connect' never fires again) and the reconnect loop stops.
//   - unbounded reconnect with jittered backoff, capped at 5s. A bounded
//     loop turns every screen-lock, overnight TV and flaky Wi-Fi into a
//     dead screen; socket.io retried forever and so do we.
// The transport is injected (makeSocket) so the same class runs in the
// browser (global WebSocket) and in the Node suites (the ws package).
//
// Envelope (spec docs/cloudflare-migration.md section 4.3):
//   client -> {t:"req", id:7, ev:"game:action", data:{...}}
//   server -> {t:"ack", id:7, res:{ok:true}}
//   server -> {t:"ev",  ev:"view", data:{...}}
//   keepalive: the literal text "ping" -> "pong" (a Cloudflare DO answers
//   it at the edge without waking; browser JS cannot send protocol pings)

export interface LinkSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: (() => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onclose: ((e: { code: number; reason?: string }) => void) | null
}

export interface LinkOptions {
  // Transport factory — called on every (re)connect attempt.
  makeSocket: (url: string) => LinkSocket
  // False = manual mode for the suites: no automatic reconnect, exactly
  // like socket.io's reconnection:false.
  reconnect?: boolean
  // App-level keepalive cadence (default 30s).
  pingMs?: number
}

type Ack = (res: unknown) => void
const UPDATE_CLOSE = 4426 // the server is newer/older than this bundle
const NO_ROOM_CLOSE = 4404 // the code has no room behind it — a verdict, not a blip

// Module-scoped minimal shape of the one DOM API this file touches: the
// suites import this file through the server program (no DOM lib), and
// the client program's Document satisfies it structurally.
declare const document: { visibilityState: string; addEventListener(ev: string, cb: () => void): void } | undefined

export class Link {
  connected = false
  private ws: LinkSocket | null = null
  private seq = 0
  private acks = new Map<number, Ack>()
  private subs = new Map<string, Set<(d: unknown) => void>>()
  private attempt = 0
  private closedByUs = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private pending: Array<{ ev: string; data: unknown; ack?: Ack }> = []
  private urlFn: () => string
  private options: LinkOptions

  // (No TS parameter properties: the Node suites import this file through
  // type-stripping, which only supports erasable syntax.)
  constructor(url: () => string, opts: LinkOptions) {
    this.urlFn = url
    this.options = opts
    this.open()
    // iOS kills sockets on screen lock and suspends timers; the unlock
    // must FORCE an immediate reconnect attempt (a suspended backoff
    // timer would otherwise sleep for minutes). Browser-only API, so
    // guard for the Node suites.
    if (typeof document !== 'undefined' && this.options.reconnect !== false) {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && !this.connected && !this.closedByUs) {
          if (this.retryTimer) clearTimeout(this.retryTimer)
          this.retryTimer = null
          this.open()
        }
      })
    }
  }

  on<T = unknown>(ev: string, cb: (d: T) => void): void {
    let set = this.subs.get(ev)
    if (!set) {
      set = new Set()
      this.subs.set(ev, set)
    }
    set.add(cb as (d: unknown) => void)
  }

  // The two call shapes the app uses: emit(ev, data, ack) and emit(ev,
  // ack). Emits before the socket opens are BUFFERED (socket.io parity —
  // the suites and the app both rely on a tap during a blip going
  // through on the next connect), with a cap so a runaway loop can't
  // grow the buffer forever.
  emit(ev: string, dataOrAck?: unknown, maybeAck?: unknown): void {
    const ack: Ack | undefined =
      typeof dataOrAck === 'function' ? (dataOrAck as Ack) : typeof maybeAck === 'function' ? (maybeAck as Ack) : undefined
    const data = typeof dataOrAck === 'function' ? {} : (dataOrAck ?? {})
    if (!this.connected || !this.ws) {
      if (this.pending.length >= 200) {
        ack?.({ ok: false, error: 'Reconnecting' })
        return
      }
      this.pending.push({ ev, data, ack })
      return
    }
    this.send(ev, data, ack)
  }

  private send(ev: string, data: unknown, ack?: Ack): void {
    const id = ++this.seq
    if (ack) this.acks.set(id, ack)
    this.ws!.send(JSON.stringify({ t: 'req', id, ev, data }))
  }

  // Manual close (suite teardown, deliberate exits): stops the loop.
  disconnect(): void {
    this.closedByUs = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.ws?.close(1000, 'bye')
    this.dropSocket()
    // a manual close abandons whatever was buffered (socket.io parity:
    // the suites rely on a disconnected socket never delivering)
    this.pending.length = 0
  }

  private open(): void {
    if (this.closedByUs) return
    // A previous attempt may still be CONNECTING when the visibility
    // kick dials again — this attempt supersedes it, and every handler
    // below is identity-guarded so a late stale open/close can never
    // wedge the live socket (a stale open gets closed on arrival; a
    // stale close is not our disconnect).
    const ws = (this.ws = this.options.makeSocket(this.urlFn()))
    ws.onopen = () => {
      if (this.ws !== ws) {
        try {
          ws.close()
        } catch {
          /* already gone */
        }
        return
      }
      this.connected = true
      // the backoff resets on the first SERVER frame (onmessage), not
      // here: a server that accepts and then closes (4404) would
      // otherwise keep the retry delay at its minimum forever
      this.pingTimer = setInterval(() => {
        if (this.ws === ws) ws.send('ping')
      }, this.options.pingMs ?? 30_000)
      // buffered pre-connect emits ride the fresh socket (socket.io
      // parity), then the app learns the world is back
      while (this.pending.length > 0) {
        const p = this.pending.shift()!
        this.send(p.ev, p.data, p.ack)
      }
      this.fire('connect')
    }
    ws.onmessage = (e) => {
      if (this.ws !== ws) return // superseded mid-handshake
      this.attempt = 0
      if (e.data === 'pong') return
      let m: unknown
      try {
        m = JSON.parse(String(e.data))
      } catch {
        return // garbage off the wire is dropped, never fatal client-side
      }
      const f = m as { t?: unknown; id?: unknown; res?: unknown; ev?: unknown; data?: unknown }
      if (f.t === 'ack' && typeof f.id === 'number') {
        const ack = this.acks.get(f.id)
        this.acks.delete(f.id)
        ack?.(f.res)
      } else if (f.t === 'ev' && typeof f.ev === 'string') {
        this.fire(f.ev, f.data)
      }
    }
    ws.onclose = (e) => {
      if (this.ws !== ws) return // superseded: not our disconnect
      this.dropSocket()
      this.connected = false
      for (const a of this.acks.values()) a({ ok: false, error: 'Connection lost' })
      this.acks.clear()
      this.fire('disconnect', { code: e.code, reason: e.reason })
      if (e.code === UPDATE_CLOSE) {
        // The server speaks a different protocol generation: the update
        // pill is the only sane next step, and reconnecting is noise.
        this.closedByUs = true
        this.fire('update')
        return
      }
      if (e.code === NO_ROOM_CLOSE) {
        // The code has no room behind it — same verdict class as the
        // update close: reconnecting a dead code forever would spin
        // "Reconnecting…" eternally instead of the honest no-room
        // message (the UX council's ship-blocker).
        this.closedByUs = true
        return
      }
      if (this.closedByUs || this.options.reconnect === false) return
      const backoff = Math.min(5_000, 500 * 2 ** this.attempt) * (0.5 + Math.random())
      this.attempt++
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        this.open()
      }, backoff)
    }
  }

  private dropSocket(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = null
    if (this.ws) {
      this.ws.onopen = null
      this.ws.onmessage = null
      this.ws.onclose = null
    }
    this.ws = null
  }

  private fire(ev: string, d?: unknown): void {
    this.subs.get(ev)?.forEach((cb) => cb(d))
  }
}

