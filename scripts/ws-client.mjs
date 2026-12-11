// Node-side Link transport for the suites: adapts the ws package to the
// property-assignment surface src/client/link.ts speaks, with reconnect
// disabled — the direct equivalent of socket.io's reconnection:false the
// smoke and malformed suites have always relied on (a rate-disconnected
// flood socket must NOT come back on its own).

import { WebSocket } from 'ws'
import { Link } from '../src/client/link.ts'

function makeSocket(url) {
  const w = new WebSocket(url)
  const s = {
    send: (d) => w.send(d),
    close: (c, r) => w.close(c, r),
    onopen: null,
    onmessage: null,
    onclose: null,
  }
  w.on('open', () => s.onopen?.())
  w.on('message', (data) => s.onmessage?.({ data }))
  w.on('close', (code, reason) => s.onclose?.({ code, reason: reason?.toString?.() }))
  // transport errors surface as close; keep the process un-noised
  w.on('error', () => {})
  return s
}

export function client(url) {
  return new Link(() => url, { makeSocket, reconnect: false })
}
