// ── Connection UX: the quota rest + the reconnect blip ──
// The body-level surfaces that ride the CONNECTION rather than the
// game state. Imported by main.ts for its side effects — it registers
// its own socket reactions, exactly once.
//
//   - room:limited: the free plan's daily write cap is exhausted. The
//     table is RESTING, not gone (the F9 rule: play continues against
//     in-memory state; only the biller paused). A persistent,
//     dismissable banner — the wallet and the table stay visible
//     underneath, because hiding money for hours is the biggest panic
//     trigger there is. The resume time prints in the PHONE'S OWN
//     timezone (next 00:00 UTC), never as jargon.
//   - the reconnect blip: while a live view exists and the socket is
//     down, a slim fixed banner says so and the countdown chips gray
//     out with it — a stale deadline ticking at full colour is a lie.
//     On reconnect, one toast if the game moved on without you.

import { socket } from './net.js'
import { getView } from './state.js'
import { toast } from './shared.js'

// next 00:00 UTC, in the phone's own clock
function localResumeTime(): string {
  const next = new Date()
  next.setUTCHours(24, 0, 0, 0)
  return next.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function showLimited(limited: boolean): void {
  const existing = document.querySelector('.limited-banner')
  if (!limited) {
    existing?.remove()
    return
  }
  if (existing) return // already telling the story
  const el = document.createElement('div')
  el.className = 'limited-banner'
  el.innerHTML = `
    <div class="lb-copy">
      <b>The party's free hosting hit its daily cap — the table is resting, not gone.</b>
      <span>Your cash, deeds and seat are all safe. It picks up right where it left off at ${localResumeTime()}. Nothing to do for now.</span>
      <span class="lb-hedge">If the room has closed by then, your host starts a fresh one and shares the new code.</span>
    </div>
    <button class="lb-close" aria-label="Dismiss">&times;</button>`
  el.querySelector('.lb-close')?.addEventListener('click', () => el.remove())
  document.body.appendChild(el)
}

function showConnBanner(down: boolean): void {
  document.body.classList.toggle('mp-offline', down)
  const existing = document.querySelector('.connbanner')
  if (!down) {
    existing?.remove()
    return
  }
  if (existing || !getView()) return
  const el = document.createElement('div')
  el.className = 'connbanner'
  el.innerHTML = `<span>Connection blipped — finding your seat again…</span>`
  document.body.appendChild(el)
}

// F11: the game moved while nobody was watching — say so once, gently.
let lastSeen: { turn: number; phase: string } | null = null

socket.on('room:limited', (p: { limited?: boolean } | undefined) => {
  showLimited(Boolean(p?.limited))
})

socket.on('disconnect', () => {
  const v = getView()
  lastSeen = v ? { turn: v.turn, phase: v.phase } : null
  showConnBanner(true)
})

socket.on('connect', () => {
  showConnBanner(false)
  const v = getView()
  if (lastSeen && v && (v.turn !== lastSeen.turn || v.phase !== lastSeen.phase)) {
    toast('Back online — the game kept moving while you were away')
  }
  lastSeen = null
})
