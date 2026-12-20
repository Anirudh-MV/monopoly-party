// ── Connection lifecycle ──
// The room-bound socket, the update pill, the rejoin path and the emit
// helpers every other module speaks through. The push reactions that
// span the render/sheet/overlay layers (lobby, view, room:closed,
// kicked) are registered by main.ts, the composition root.
//
// The socket is BOUND TO A ROOM: on the Durable Object host the URL
// itself is the room (/ws/CODE — the code the DO is named by); on the
// Node host the same URL is accepted with the path code ignored, and
// events carry the codes as they always have. One client, both hosts.

import { BoundSocket, makeBrowserSocket, wsUrl } from '../bound-socket.js'
import { bootReady } from '../boot-config.js'
import { startUpdater } from '../version-check.js'
import type { Action } from '../../shared/types.js'
import {
  getMyCode,
  getMyPlayerId,
  getMyToken,
  setComposer,
  setJoinCode,
  setJoinStage,
  setJoinStatus,
  setLobby,
  setMyCode,
  setMyPlayerId,
  setMyToken,
  setRejoinPending,
  setView,
} from './state.js'
import { toast } from './shared.js'
import { render } from './screens.js'

export interface JoinAck {
  ok: boolean
  code?: string
  playerId?: string
  token?: string
  error?: string
}
export interface RejoinAck {
  ok: boolean
  code?: string
  playerId?: string
  error?: string
}

// The phone's room-bound socket. The DO's unknown-room close is a
// VERDICT: the stored session is stale (or the typed code is dead) —
// clear it, say exactly what happened, and land the guest back at the
// name stage where the code field and the message share a screen (the
// UX council's ship-blocker: the old flow stranded them on the piece
// stage with a 2.6s toast, then silently redialed forever).
export const socket = new BoundSocket({
  url: wsUrl,
  makeSocket: makeBrowserSocket,
  onNoRoom: () => {
    toast('No room with that code — check the TV for a fresh one.')
    setMyToken(null)
    setMyPlayerId(null)
    setRejoinPending(false)
    setJoinStage('name')
    setJoinStatus('No room with that code — the party may have moved on. Get the fresh code from the TV.')
    render()
  },
})

// update detection: pockets hold stale tabs for hours — prompt when the
// server moves on (reload is safe: the rejoin token restores the seat).
// Registered on the proxy: the forced check rides every (re)connect
// and the 4426 close, across dials.
startUpdater({
  socket: { on: (ev: string, fn: () => void) => socket.on(ev, fn) },
  title: 'Update ready',
  note: 'Tap Refresh — you keep your seat and your cash.',
  button: 'Refresh',
})

// The stored session reattaches the seat on every connect — wallet,
// deeds and jail cards intact. This is the seamless-rejoin path: the
// token needs its room's code (the DO's URL IS the room), so both ride
// in storage.
function rejoinNow(): void {
  const token = getMyToken()
  if (!token) return
  setRejoinPending(true)
  socket.emit('room:rejoin', { token }, (res: RejoinAck) => {
    if (res.ok) {
      setMyPlayerId(res.playerId ?? getMyPlayerId())
      localStorage.setItem('mp-playerid', getMyPlayerId() ?? '')
    } else if (res.error !== 'Connection lost') {
      // only a real refusal clears the seat: a socket that dropped
      // mid-rejoin (deploy blip, 4426, Wi-Fi) keeps its token and the
      // next connect retries
      localStorage.removeItem('mp-token')
      localStorage.removeItem('mp-playerid')
      setMyToken(null)
      setMyPlayerId(null)
      // The room is alive but this seat is gone (kicked or forfeited
      // while the phone was away, or the token was retired). Drop the
      // stale screens too: a kept view/lobby would leave the phone on a
      // frozen game screen with no seat to act from. Land on the name
      // stage with this room's code prefilled and say why.
      const code = getMyCode()
      setMyCode(null)
      setView(null)
      setLobby(null)
      setComposer(null)
      setJoinStage('name')
      if (code) setJoinCode(code)
      setJoinStatus(res.error ?? 'Your seat in this room is gone — join again with the code.')
    }
    setRejoinPending(false)
    render()
  })
}

// A stored session dials its room on load (the update pill + render
// reactions replay onto the connection automatically) — after the boot
// config knows where to dial. The URL's ?code= is EXPLICIT FRESH INTENT
// and beats the stored session: a phone with an old room's session
// scanning a NEW table's QR must join the table it just scanned, not
// silently rejoin the old room (the game council's wrong-room router).
// Same code (a returning bookmark) → the seamless rejoin, as ever.
{
  const urlCode = (new URLSearchParams(location.search).get('code') ?? '').toUpperCase()
  const token = getMyToken()
  const code = getMyCode()
  if (token && code && (!urlCode || urlCode === code)) {
    void bootReady.then(() => socket.connectTo(code, () => rejoinNow()))
  }
}

// A dead socket silently queues emits forever — every player-initiated
// send must say so instead of swallowing the tap.
export function ensureConnected(): boolean {
  if (socket.connected) return true
  toast('Reconnecting — hang on a sec')
  return false
}

export function send(a: Action): void {
  if (!ensureConnected()) return
  socket.emit('game:action', a, (res: { ok: boolean; error?: string }) => {
    if (!res.ok) toast(res.error ?? 'Not allowed right now')
  })
}
