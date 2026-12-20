// ── TV / host screen ──
// A WebGL board (board3d.ts) fills the screen; slim HTML overlays carry the
// turn queue, ticker, 3D dice, and the center spotlight. Cards are a two-step
// affair: the TV prompts ("open it on the phone"), then plays the chest/wheel
// reveal when the drawer acts. Light theme by default, dark via the toggle.
// Read-only by design — the game's authoritative state lives on the server.

import QRCode from 'qrcode'
import { BOARD, GROUP_COLORS, groupIndices, isStreet } from '../../shared/board.js'
import { TOKENS } from '../../shared/tokens.js'
import { CODE_RE, CODE_LEN } from '../../shared/codes.js'
import { avatarThumbnail } from '../tokens3d.js'
import { debtBlurb, finalWorth, rentFor, roundOf } from '../../shared/rules.js'
import { cardEffectLine } from '../../shared/card-effect.js'
import { cardFace, deedChip, deedFull } from '../deed-card.js'
import type { ColorGroup, HostView, LobbyInfo, PlayerState } from '../../shared/types.js'
import { Board3D } from './board3d.js'
import { announce, bruh, doublesStreak, heeHee, setVoiceEnabled, unlockAudio, voiceEnabled } from './voice.js'
import { BoundSocket, makeBrowserSocket, wsUrl } from '../bound-socket.js'
import { startUpdater } from '../version-check.js'
import { bootReady } from '../boot-config.js'

interface HostAck {
  ok: boolean
  code?: string
  hostToken?: string
  urls?: string[]
  error?: string
}

const $app = document.getElementById('app') as HTMLElement

// ── theme ──
type Theme = 'light' | 'dark'
let theme: Theme = (localStorage.getItem('mp-theme') as Theme | null) ?? 'light'
function applyTheme(t: Theme): void {
  theme = t
  localStorage.setItem('mp-theme', t)
  document.documentElement.dataset.theme = t
  board3d.setTheme(t)
}
document.documentElement.dataset.theme = theme

const board3d = new Board3D(document.body)
board3d.setTheme(theme)

// first tap anywhere unlocks the TV's voice (browser autoplay policy)
window.addEventListener('pointerdown', unlockAudio, { capture: true })

// persistent corner controls, outside #app so re-renders never destroy
// them. One fixed flex column — buttons join the stack automatically, no
// hand-tuned per-button tops (that drift is what once piled them up).
const corner = document.createElement('div')
corner.className = 'cornerctl'
document.body.appendChild(corner)

// theme toggle
const themeBtn = document.createElement('button')
themeBtn.className = 'themetoggle'
themeBtn.textContent = theme === 'light' ? 'Dark' : 'Light'
themeBtn.addEventListener('click', () => {
  applyTheme(theme === 'light' ? 'dark' : 'light')
  themeBtn.textContent = theme === 'light' ? 'Dark' : 'Light'
})
corner.appendChild(themeBtn)

// the announcer toggle — speech narration + the card sounds
const voiceBtn = document.createElement('button')
voiceBtn.className = 'themetoggle voicetoggle'
voiceBtn.textContent = voiceEnabled() ? '🔊' : '🔇'
voiceBtn.addEventListener('click', () => {
  setVoiceEnabled(!voiceEnabled())
  voiceBtn.textContent = voiceEnabled() ? '🔊' : '🔇'
})
corner.appendChild(voiceBtn)

// god console toggle — the operator's emergency exit for mid-game trouble
const godBtn = document.createElement('button')
godBtn.className = 'themetoggle godtoggle'
godBtn.textContent = 'God'
godBtn.addEventListener('click', () => {
  godOpen = !godOpen
  render()
})
corner.appendChild(godBtn)

function sendGod(payload: Record<string, unknown>, onResult?: (res: Record<string, unknown>) => void): void {
  socket.emit('god:command', payload, (res: { ok: boolean; error?: string; snapshot?: unknown }) => {
    if (!res.ok) {
      godStatus = res.error ?? 'Command failed'
      render()
    }
    onResult?.(res as Record<string, unknown>)
  })
}

// The TV's room-bound socket: the URL is the room on the DO host (the
// Node host accepts the same shape). An unknown-room close lands on
// the start screen with the explanation — never a silent re-mint
// (creation is a deliberate act on the public host).
const socket = new BoundSocket({
  url: wsUrl,
  makeSocket: makeBrowserSocket,
  onNoRoom: () => {
    landWithStatus('Your last room closed while this screen was away — start a fresh one below.')
  },
})
// update detection: the TV runs for hours — prompt when the server moves
// on to a newer build (reload is safe: the host token reclaims the seat)
startUpdater({
  socket: { on: (ev: string, fn: () => void) => socket.on(ev, fn) },
  title: 'Update ready',
  note: 'A new version is live. Refresh — your room and game are safe.',
  button: 'Refresh now',
})
let view: HostView | null = null
let lobby: LobbyInfo | null = null
let urls: string[] = []
let gameBuilt = false

// mirrored-screen mode: this TV shows a room created on another screen
let isWatcher = false
let watcherCode: string | null = localStorage.getItem('mp-watch')
// the TV's two-tap "New room" arm state (lobby only)
let resetArmed = false

function setWatcher(on: boolean): void {
  isWatcher = on
  // the god console belongs to the primary screen only
  godBtn.style.display = on ? 'none' : ''
  render()
}

// animation bookkeeping
let lastDiceKey = ''
let lastCardSeq = 0
let revealUntil = 0
// the frozen card-effect line: computed ONCE per cardDrawSeq at draw time
// and reused for the whole reveal window — a repairs bill can never shrink
// mid-reveal while a 90s raise-funds freeze and autoSettle mutate the
// estate. Static lines are immune by construction.
let tvEffectSeq = -1
let tvEffectLine = ''

// god console
let godOpen = false
let godPropSpace: number | null = null
let godStatus = ''
// two-tap kick confirm: the first tap arms the row, the second sends
let godKickPending: string | null = null

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

// the player's 3D avatar in their chosen colour — replaces the emoji
// beside every name on the TV (thumbnails cached per model+colour)
function avathumb(p?: { token: string; color: string } | null): string {
  if (!p) return ''
  if (!TOKENS.includes(p.token)) return `${esc(p.token)} `
  return `<img class="avathumb" src="${avatarThumbnail(TOKENS.indexOf(p.token), p.color)}" alt="${esc(p.token)}" draggable="false" /> `
}

// ── Room attach, driven by the URL ──
// A fresh visit mints a room automatically (no "Create" click) and the code is
// written into the URL via history.replaceState (?room=CODE), so reloading
// this tab returns to the same TV view. Opening a room link on a screen that
// never hosted it attaches as a view-only mirror instead of minting a second
// room.
function roomCodeFromUrl(): string | null {
  const c = (new URLSearchParams(location.search).get('room') ?? '').trim().toUpperCase()
  return CODE_RE.test(c) ? c : null
}

function setRoomInUrl(code: string | null): void {
  const u = new URL(location.href)
  if (code) u.searchParams.set('room', code)
  else u.searchParams.delete('room')
  history.replaceState(null, '', u.href)
}

// Adopt a room this screen now hosts — shared by the create POST,
// reset (ack) and room:moved (co-host tabs), so the paths can't drift.
function adoptRoom(res: { code?: string; hostToken?: string; urls?: string[] }): void {
  if (!res.code || !res.hostToken) return
  localStorage.setItem(`mp-host-${res.code}`, res.hostToken)
  setRoomInUrl(res.code)
  urls = res.urls ?? []
  if (isWatcher) {
    watcherCode = null
    localStorage.removeItem('mp-watch')
    setWatcher(false)
  }
  // The 'lobby' event arrived before this ack with urls still empty —
  // repaint so the QR and join URL show the real address.
  render()
}

// The landing's status line (a closed room, a failed check) — shown on
// the start screen, cleared by the next render cycle that shows a room.
let landingStatus = ''
function landWithStatus(msg: string): void {
  landingStatus = msg
  lobby = null
  view = null
  gameBuilt = false
  render()
}

// ── Start a party: the deliberate create ──
// A fresh visit gets the start screen (the old silent auto-mint cannot
// survive the public host's human check — a challenge needs a gesture).
// One POST mints the room on both hosts, then this screen dials it and
// claims the host seat.
async function startParty(): Promise<void> {
  const cfg = await fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()).catch(() => null)
  let turnstileToken: string | undefined
  if (cfg?.turnstileSitekey) {
    const token = await armTurnstile(String(cfg.turnstileSitekey))
    if (!token) {
      landWithStatus('That check did not pass — no room was created. Give it another go.')
      return
    }
    turnstileToken = token
  }
  const res = await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ turnstileToken }),
  })
    .then((r) => r.json())
    .catch(() => null)
  if (!res?.ok) {
    landWithStatus(res?.error ?? 'Could not start a room — give it another go.')
    return
  }
  landingStatus = ''
  adoptRoom(res)
  dialAttach(String(res.code))
}

// The human check, inline under the create button (sized and themed on
// the start screen; the token rides the create POST).
function armTurnstile(sitekey: string): Promise<string | null> {
  return new Promise((resolve) => {
    const host = $app.querySelector('.landing')
    if (!host) return resolve(null)
    const box = document.createElement('div')
    box.className = 'tsbox'
    host.appendChild(box)
    const done = (t: string | null): void => resolve(t)
    const boot = (): void => {
      const w = window as unknown as { turnstile?: { render: (el: HTMLElement, o: Record<string, unknown>) => void } }
      w.turnstile?.render(box, {
        sitekey,
        theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
        callback: (t: string) => done(t),
        'error-callback': () => done(null),
        'expired-callback': () => done(null),
      })
    }
    const w = window as unknown as { turnstile?: unknown }
    if (w.turnstile) boot()
    else {
      const s = document.createElement('script')
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
      s.async = true
      s.onload = boot
      s.onerror = () => done(null)
      document.head.appendChild(s)
    }
    setTimeout(() => done(null), 60_000) // a forgotten tab gives up quietly
  })
}

// ── Attach this screen to a room's endpoint ──
// The primary TV reclaims its host seat (the token is per-code); a
// screen that never hosted the link mirrors it instead. onConnect fires
// on EVERY connect of the dial — the reattach after a deploy drop or a
// Wi-Fi blip rides the same path as the first claim.
function dialAttach(code: string): void {
  socket.connectTo(code, () => {
    const hostToken = localStorage.getItem(`mp-host-${code}`)
    if (hostToken) {
      socket.emit('room:hostJoin', { code, hostToken }, (res: HostAck) => {
        if (res.ok) {
          urls = res.urls ?? urls
          // this screen is the primary TV — mirror mode is over
          if (isWatcher) {
            watcherCode = null
            localStorage.removeItem('mp-watch')
            setWatcher(false)
          }
        } else if (res.error !== 'Connection lost') {
          // the room is gone — drop the stale token, land on the start
          // screen with the explanation. A dropped socket is NOT a
          // refusal: the Link fails pending acks with "Connection lost"
          // (a 4426 update close, a deploy blip) and the next connect
          // reclaims the seat — wiping the token there orphaned a live
          // room.
          localStorage.removeItem(`mp-host-${code}`)
          setRoomInUrl(null)
          landWithStatus('Your last room closed while this screen was away — start a fresh one below.')
        }
        render()
      })
    } else {
      emitWatch(code)
    }
  })
}

// Mirror a room on this screen (the mirror form, the watcher's
// room:closed follow): dial the endpoint, then attach read-only.
function watchRoom(code: string, onFail?: () => void): void {
  socket.connectTo(code, () => emitWatch(code, onFail))
}

function emitWatch(code: string, onFail?: () => void): void {
  socket.emit('room:watch', { code }, (res: HostAck) => {
    if (!res.ok) {
      onFail?.()
      return
    }
    watcherCode = res.code ?? code
    localStorage.setItem('mp-watch', watcherCode)
    setRoomInUrl(watcherCode)
    urls = res.urls ?? urls
    // 'lobby'/'view' arrived before this ack — repaint in mirror mode
    setWatcher(true)
  })
}

// ── The boot attach: a room in the URL, a stored mirror, or the
// deliberate start screen for a fresh visit — after the boot config
// knows where to dial ──
void bootReady.then(() => {
  const urlCode = roomCodeFromUrl()
  if (urlCode) dialAttach(urlCode)
  else if (watcherCode && CODE_RE.test(watcherCode)) dialAttach(watcherCode)
  // else: fresh visit — the landing's Start a party button is the door
  // (no auto-mint; the public host's creation is a deliberate act)
})

socket.on('lobby', (l: LobbyInfo) => {
  lobby = l
  view = null
  gameBuilt = false
  resetArmed = false // any lobby repaint disarms the two-tap New room
  render()
})

// A co-host tab when another screen resets the room — the party moved
// to a NEW endpoint: adopt the fresh code and dial it (the old socket
// is closing underneath this handler).
socket.on('room:moved', (p: { code?: string; hostToken?: string; urls?: string[] }) => {
  if (!p.code || !CODE_RE.test(p.code)) return
  landingStatus = ''
  adoptRoom(p)
  dialAttach(p.code)
})

// The DO's reset/expiry close: a mirror follows the new code; a primary
// screen (non-watcher) learns the destination via the reset ACK or the
// moved event instead — the initiator's ack carries it.
socket.on('room:closed', (p: { code?: string }) => {
  if (!isWatcher) return
  const code = p.code ?? ''
  if (!CODE_RE.test(code)) return
  watchRoom(code, () => {
    watcherCode = null
    localStorage.removeItem('mp-watch')
    setWatcher(false)
  })
})

socket.on('view', (v: HostView) => {
  view = v
  lobby = null
  render()
  announceView(v)
})

// The free plan's daily write cap: the TV is the shared explanation
// surface, so it gets the UNDISMISSABLE center cover (the phones keep
// their game view under a dismissable banner). The resume time prints
// in this screen's own clock — never UTC jargon at a party.
socket.on('room:limited', (p: { limited?: boolean } | undefined) => {
  const on = Boolean(p?.limited)
  document.querySelector('.limited-overlay')?.remove()
  if (!on) return
  const next = new Date()
  next.setUTCHours(24, 0, 0, 0)
  const resume = next.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const overlay = document.createElement('div')
  overlay.className = 'limited-overlay'
  overlay.innerHTML = `
    <div class="cardprompt limited-card">
      <b>Free hosting cap reached — the game is paused, everything is saved.</b>
      <span>It resumes at ${esc(resume)}.</span>
    </div>`
  document.body.appendChild(overlay)
})

// ── the announcer ──
// Diffs consecutive views and narrates the moments: rolls, purchases,
// rent owed, auctions, arrests, the winner — plus the two card sounds.
let annPrev: HostView | null = null
let annArmed = false

function announceView(v: HostView): void {
  const prev = annPrev
  annPrev = v
  if (!annArmed) {
    annArmed = true
    return // first sight (connect/reconnect): never replay old events
  }
  if (!prev) return
  const nameOf = (id: string | null | undefined): string => v.players.find((p) => p.id === id)?.name ?? 'someone'

  // a fresh roll: "Maya rolled a 9" — and doubles escalate, one clip per
  // streak length (three in a row is also the road to jail)
  if (v.dice && `${v.turn}:${v.dice.join()}` !== `${prev.turn}:${(prev.dice ?? []).join()}`) {
    announce(`${nameOf(v.currentPlayerId)} rolled a ${v.dice[0] + v.dice[1]}`)
    if (v.dice[0] === v.dice[1]) doublesStreak(Math.max(1, v.doubles))
  }

  // card landings: the party sounds
  if (v.pendingCardDraw && !prev.pendingCardDraw) {
    if (v.pendingCardDraw.deck === 'chance') heeHee()
    else bruh()
  }

  // purchase: the pending offer cleared and the buyer owns the space now
  if (prev.pendingPurchase != null && v.pendingPurchase == null) {
    const st = v.props[prev.pendingPurchase]
    if (st && st.owner && st.owner === prev.currentPlayerId) {
      announce(`${nameOf(st.owner)} bought ${BOARD[prev.pendingPurchase].name}`)
    }
  }

  // a new auction
  if (v.auction && !prev.auction) {
    announce(`${BOARD[v.auction.space].name} goes to auction`)
  }

  // an announced arrest
  if (v.pendingJail && !prev.pendingJail) {
    announce(`${nameOf(v.pendingJail.player)} is under arrest`)
  }

  // a debt just went active — rent, taxes, card fees, the jail fine. Same
  // dedup as before (debtor, amount or memo changed), minus the Rent-only
  // filter: every prompt is spoken now, not just rents. The creditor is part
  // of the key: a pay-each-player relay has the same debtor/amount/memo per
  // row and names a DIFFERENT player each time — each row is its own newly
  // active debt and must be announced (council audit, defa52b round).
  if (
    v.debt &&
    (!prev.debt ||
      prev.debt.debtor !== v.debt.debtor ||
      prev.debt.amount !== v.debt.amount ||
      prev.debt.memo !== v.debt.memo ||
      prev.debt.creditor !== v.debt.creditor)
  ) {
    const rent = v.debt.memo?.startsWith('Rent: ') ? `, ${debtBlurb(v.debt)}` : ''
    announce(`${nameOf(v.debt.debtor)} owes ${v.debt.amount} dollars to ${v.debt.creditor ? nameOf(v.debt.creditor) : 'the bank'}${rent}`)
  }

  // game over
  if (v.phase === 'GAME_OVER' && v.winner && prev.phase !== 'GAME_OVER') {
    // a worth tie can share the win - the announce must match the screens'
    // "share the win" copy rather than naming a single winner (final audit
    // of the round-caps round)
    const shared = (v.winners ?? []).filter((id) => v.players.some((p) => p.id === id && !p.bankrupt))
    announce(shared.length > 1 ? `${shared.map((id) => nameOf(id)).join(' and ')} share the win!` : `${nameOf(v.winner)} wins the game!`)
  }
}

$app.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest('[data-act]') as HTMLElement | null
  if (!el) return
  if (el.dataset.act === 'create') {
    void startParty()
  } else if (el.dataset.act === 'watch') {
    const input = document.getElementById('watchcode') as HTMLInputElement | null
    const code = (input?.value ?? '').trim().toUpperCase()
    if (!code || !CODE_RE.test(code)) return
    watchRoom(code, () => {
      if (input) {
        input.value = ''
        input.style.outline = '2px solid #d64545'
      }
    })
  } else if (el.dataset.act === 'start') {
    socket.emit('game:start', {}, (res: { ok: boolean; error?: string }) => {
      if (!res.ok) console.warn('start failed:', res.error)
    })
  } else if (el.dataset.act === 'setTimer') {
    const ms = Number(JSON.parse(el.dataset.args ?? '{}').ms ?? 300000)
    socket.emit('room:settings', { turnTimeoutMs: ms }, (res: { ok: boolean; error?: string }) => {
      if (!res.ok) console.warn('timer change failed:', res.error)
    })
  } else if (el.dataset.act === 'setRounds') {
    // Game-length presets (the worth victory): Quick / Standard / Classic.
    const roundsCap = Number(JSON.parse(el.dataset.args ?? '{}').roundsCap ?? 0)
    socket.emit('room:settings', { roundsCap }, (res: { ok: boolean; error?: string }) => {
      if (!res.ok) console.warn('rounds change failed:', res.error)
    })
  } else if (el.dataset.act === 'resetRoom') {
    // two-tap arm, TV style: first tap swaps the label, second tap fires
    if (!resetArmed) {
      resetArmed = true
      el.textContent = 'Tap again — new room code'
      return
    }
    resetArmed = false
    socket.emit('room:reset', (res: HostAck) => {
      if (!res.ok) {
        console.warn('new room failed:', res.error)
        render()
        return
      }
      // the reset is a cross-DO handoff on the CF host: the ack carries
      // the fresh room, this screen dials the new endpoint
      landingStatus = ''
      adoptRoom(res)
      if (res.code) dialAttach(String(res.code))
    })
  }
})

// ── Render dispatch ──

function render(): void {
  if (view) {
    renderGame(view)
    return
  }
  board3d.setIdle()
  if (lobby) {
    renderLobby(lobby)
    return
  }
  $app.innerHTML = `
    <div class="landing">
      <div class="logo">🎲</div>
      <h1>MONOPOLY PARTY</h1>
      <p class="tag">The couch co-op edition — your phone is your wallet.</p>
      ${landingStatus ? `<p class="hint status">${esc(landingStatus)}</p>` : ''}
      <p class="hint">One quick human check keeps party crashers out — your room appears right after.</p>
      <button class="big" data-act="create">Start a party</button>
      <div class="mirrorbox">
        <p class="hint">The game is already running on another screen? Mirror it here:</p>
        <div class="mirrorform">
          <input id="watchcode" maxlength="${CODE_LEN}" placeholder="ROOM CODE" autocomplete="off" spellcheck="false" />
          <button class="chip" data-act="watch">Mirror</button>
        </div>
      </div>
    </div>`
}

// ── Lobby ──

function renderLobby(l: LobbyInfo): void {
  const players = l.players
    .map(
      (p) =>
        `<li${p.id === l.hostId ? ' class="crowned"' : ''}><span class="dot" style="background:${p.color}"></span><span class="ptoken">${avathumb(p)}</span><span class="pname">${esc(p.name)}</span>${p.id === l.hostId ? '<span class="crown">Host</span>' : ''}${p.connected ? '' : '<em class="off">offline</em>'}</li>`,
    )
    .join('')
  $app.innerHTML = `
    <div class="lobby${l.players.length > 4 ? ' many' : ''}">
      <div class="lobbyleft">
      <h1>MONOPOLY PARTY</h1>
      <div class="roomcard">
        <div class="code-label">ROOM CODE</div>
        <div class="code">${l.code}</div>
        <canvas id="qr" width="260" height="260"></canvas>
        <div class="url">${esc(urls[0] ?? 'http://(this computer\u2019s LAN IP):3000/join')}</div>
        <p class="hint">Scan the QR — or type the URL and code on any phone</p>
        <p class="hint">Anyone with this code can join — share it with your table.</p>
      </div>
      </div>
      <div class="joined">
        <h2>PLAYERS · ${l.players.length}</h2>
        <ul class="playerlist">${players}</ul>
        ${
          isWatcher
            ? '<p class="hint">Mirroring — start, settings and God live on the primary screen</p>'
            : `<button class="big ${l.canStart ? '' : 'disabled'}" data-act="start">Start the game</button>
        ${l.canStart ? '' : '<p class="hint">Best with 3+ players — waiting…</p>'}
        <label style="margin-top:2vh">Decision timer</label>
        <div class="chips">${TIMERS.map(
          ([label, ms]) => `<button class="chip ${l.turnTimeoutMs === ms ? 'sel' : ''}" data-act="setTimer" data-args='{"ms":${ms}}'>${label}</button>`,
        ).join('')}</div>
        <label style="margin-top:1.2vh">Game length</label>
        <div class="chips">${ROUND_CAPS.map(
          ([label, cap]) => `<button class="chip ${l.roundsCap === cap ? 'sel' : ''}" data-act="setRounds" data-args='{"roundsCap":${cap}}'>${label}</button>`,
        ).join('')}</div>
        <p class="hint">The cap ends the game at the highest worth — the host picks, Standard by default.</p>
        <div style="margin-top:1.6vh"><button class="chip" data-act="resetRoom">New room</button></div>`
        }
      </div>
    </div>`
  const canvas = document.getElementById('qr') as HTMLCanvasElement | null
  if (canvas && urls[0]) {
    QRCode.toCanvas(canvas, urls[0], { width: 520, margin: 1 }).catch(() => {})
  }
  // pre-warm the exact (model, colour) thumbnails the first game frame
  // will need, while the room is still filling up
  setTimeout(() => {
    for (const p of l.players) {
      if (TOKENS.includes(p.token)) avatarThumbnail(TOKENS.indexOf(p.token), p.color)
    }
  }, 0)
}

// ── Game ──

function turnQueue(v: HostView): PlayerState[] {
  const alive = v.players.filter((p) => !p.bankrupt)
  const idx = alive.findIndex((p) => p.id === v.currentPlayerId)
  if (idx < 0) return alive
  return [...alive.slice(idx), ...alive.slice(0, idx)]
}

function renderGame(v: HostView): void {
  if (!gameBuilt) {
    $app.innerHTML = `
      <div class="game">
        <div class="overlay queue" id="queue"></div>
        <div class="overlay standings" id="standings"></div>
        <div class="overlay topbar" id="topbar"></div>
        <div class="overlay ticker" id="ticker"></div>
        <div class="dicebox" id="dicebox"></div>
        <div class="center3d" id="center"></div>
        ${godOpen ? '<div class="godpanel" id="godpanel"></div>' : ''}
      </div>`
    gameBuilt = true
  } else {
    const panel = document.getElementById('godpanel')
    if (godOpen && !panel) {
      $app.querySelector('.game')?.insertAdjacentHTML('beforeend', '<div class="godpanel" id="godpanel"></div>')
    } else if (!godOpen && panel) {
      panel.remove()
    }
  }

  // fresh card draw? play the reveal for the next few seconds — the wheel
  // finishes, the card is read, THEN the prompt clears and the piece moves
  const freshCard = v.pendingCard
  const freshReveal = v.cardDrawSeq > lastCardSeq && !!freshCard
  if (freshReveal) {
    const isChest = freshCard.deck === 'chest'
    const hold = isChest ? 2700 : 3300
    revealUntil = Date.now() + hold
    // the reveal branch only yields if something re-renders after the window
    // — and between player actions nothing else will, so schedule it
    setTimeout(() => render(), hold + 100)
  }
  lastCardSeq = v.cardDrawSeq

  // freeze the effect line at draw time, before any surface renders it
  if (v.pendingCard && v.cardDrawSeq !== tvEffectSeq) {
    tvEffectSeq = v.cardDrawSeq
    tvEffectLine = cardEffectLine(v.pendingCard, v, v.currentPlayerId) ?? ''
  }
  if (!v.pendingCard) tvEffectLine = ''

  // the piece waits for the full reveal before doing its thing:
  // spin (2.1s) → card readable (~2.4s) → prompt clears → stroll begins
  if (freshReveal) board3d.delayHops(freshCard.deck === 'chest' ? 3000 : 3600)
  else if (v.dice && `${v.turn}:${v.dice.join()}` !== lastDiceKey) board3d.delayHops(1150)

  board3d.sync(v)
  updateDice(v)
  updateQueue(v)
  updateTopbar(v)
  updateTicker(v)
  updateCenter(v)
  updateStandings(v)
  if (godOpen) updateGodPanel(v)
}

// The dice live in their OWN container, untouched by the center overlay's
// frequent innerHTML rebuilds — so the tumble never restarts mid-animation.
function updateDice(v: HostView): void {
  const el = document.getElementById('dicebox')
  if (!el) return
  if (!v.dice) {
    if (el.innerHTML !== '') {
      el.innerHTML = ''
      lastDiceKey = ''
    }
    return
  }
  const key = `${v.turn}:${v.dice.join()}`
  if (key === lastDiceKey) return // never touch mid-animation
  lastDiceKey = key
  el.innerHTML = `
    <div class="diceroll" aria-hidden="true">${dieHTML(v.dice[0], 0)}${dieHTML(v.dice[1], 0)}</div>
    <div class="roll-label">${v.dice[0]} + ${v.dice[1]} = ${v.dice[0] + v.dice[1]}</div>`
  kickDiceAnimation()
}

// Compact turn strip, top-center — out of the 3D action's way.
function updateTopbar(v: HostView): void {
  const el = document.getElementById('topbar')
  if (!el) return
  const cur = v.players.find((p) => p.id === v.currentPlayerId)
  if (v.phase === 'GAME_OVER') {
    el.innerHTML = ''
    return
  }
  const captions: string[] = []
  if (v.pendingJail) captions.push(`${v.players.find((p) => p.id === v.pendingJail?.player)?.name ?? ''} is being arrested`)
  if (v.pendingPurchase != null) captions.push(`Buy or auction ${BOARD[v.pendingPurchase].name}?`)
  if (v.pendingTax) captions.push('Choosing how to pay Income Tax…')
  if (v.trades.length > 0) captions.push(`${v.trades.length} trade offer${v.trades.length > 1 ? 's' : ''} on the table`)
  if (v.phase === 'ROLL') captions.push(cur && cur.jail ? 'Roll from jail on your phone' : 'Roll on your phone')
  el.innerHTML = `
    ${cur ? `<div class="tb-turn">${avathumb(cur)}<b>${esc(cur.name)}</b>'s turn${cur.jail ? ' · in jail' : ''}</div>` : ''}
    <div class="tb-caps">${captions.map((c) => `<span class="tb-cap">${c}</span>`).join('')}</div>`
}

// Compact landed spotlight — lives in the queue column so the screen center
// belongs to the 3D action. The chip carries the number: price when
// unowned, the live rent due when owned (a mortgaged deed never prints a
// rent — the MORTGAGED marker plus the info line say why).
function landedCompact(v: HostView): string {
  if (!v.lastLanded || v.lastLanded.playerId !== v.currentPlayerId) return ''
  const i = v.lastLanded.space
  const sp = BOARD[i]
  const st = v.props[i]
  let info = ''
  let value: string | undefined
  if ('price' in sp && st) {
    const owner = st.owner ? v.players.find((p) => p.id === st.owner) : null
    if (owner) {
      const badges =
        (st.houses > 0 ? ` · ${st.houses === 5 ? 'hotel' : `${st.houses} house${st.houses > 1 ? 's' : ''}`}` : '')
      const mtg = st.mortgaged && owner.id === v.currentPlayerId ? ' · mortgaged' : ''
      info = `${avathumb(owner)}${esc(owner.name)}${mtg}${badges}`
      if (owner.id !== v.currentPlayerId) {
        // the rent line is gated on the mortgage — the engine collects
        // nothing on a mortgaged deed, so it never prints a rent due
        info += st.mortgaged ? ' — no rent - mortgaged' : ''
        if (!st.mortgaged) {
          const diceSum = v.dice ? v.dice[0] + v.dice[1] : 7
          value = `$${rentFor(v, i, diceSum)}`
        }
      }
    } else {
      value = `$${sp.price}`
      info = v.pendingPurchase === i ? 'buy or auction?' : 'unowned'
    }
  } else if (sp.kind === 'chance' || sp.kind === 'chest') {
    info = 'card space'
  } else if (sp.kind === 'tax') {
    info = sp.percent ? 'pay $200 or 10% of worth' : `pay $${sp.flat}`
  } else if (sp.kind === 'go') {
    info = 'collect $200'
  } else if (sp.kind === 'jail') {
    info = 'just visiting'
  }
  return `<div class="qlanded">
    <div class="ql-head">LANDED</div>
    ${deedChip(v, i, { value })}
    <div class="ql-info">${info}</div>
  </div>`
}

function updateQueue(v: HostView): void {
  const el = document.getElementById('queue')
  if (!el) return
  const q = turnQueue(v)
  const [now, ...rest] = q
  if (!now) {
    el.innerHTML = ''
    return
  }
  const crown = (p: PlayerState): string => (p.id === v.hostId ? ' <span class="crown">Host</span>' : '')
  const jailBadge = (p: PlayerState): string => (p.jail ? ' <span class="jailbadge">in jail</span>' : '')
  // The round promise the cap made: derived client-side from turn and the
  // seat count (the modulus never shrinks — bankruptcy only flags). None
  // for Classic (cap 0).
  const roundBadge = v.roundsCap > 0 ? ` · ROUND ${roundOf(v.turn, v.players.length)}/${v.roundsCap}` : ''
  el.innerHTML = `
    <div class="qhead">ROOM ${esc(v.code)} · TURN ${v.turn}${roundBadge}</div>
    <div class="qnow" style="--c:${now.color}">
      <span class="qt">${avathumb(now).trim()}</span>
      <span class="qn">${esc(now.name)}${crown(now)}${jailBadge(now)}</span>
      <span class="qc">$${now.cash}</span>
    </div>
    ${rest
      .map(
        (p) => `
    <div class="qitem" style="--c:${p.color}">
      <span class="qt">${avathumb(p).trim()}</span>
      <span class="qn">${esc(p.name)}${crown(p)}${jailBadge(p)}${!p.connected ? '<em class="off">off</em>' : ''}</span>
      <span class="qc">$${p.cash}</span>
    </div>`,
      )
      .join('')}
    ${landedCompact(v)}`
}

// ── holdings standings ──
// Colour-blind ruling: never colour alone. Each group dot keeps its fill
// but carries the deed COUNT ("2/3"; a hollow dot reads 0), and a
// complete set goes bold. Pure HTML/CSS projection of the view; no
// server involvement.
const STREET_GROUPS = Object.keys(GROUP_COLORS) as ColorGroup[]

// readable ink on any group colour (lightblue/yellow need dark text)
function inkOn(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#1c2333' : '#fff'
}

function standingsOrder(v: HostView): PlayerState[] {
  return [...turnQueue(v), ...v.players.filter((p) => p.bankrupt)]
}

function updateStandings(v: HostView): void {
  const el = document.getElementById('standings')
  if (!el) return
  // On the game-over record the standings become the FINAL standings: every
  // row gains its worth breakdown (cash / deeds / buildings) so the cap's
  // numbers are transparent — finalWorth and the Income-Tax netWorth are two
  // deliberate formulas, and the visible math keeps them from ever
  // mystically disagreeing.
  const over = v.phase === 'GAME_OVER' || v.winner != null
  const winSet = new Set(v.winners ?? (v.winner ? [v.winner] : []))
  const rows = standingsOrder(v)
    .map((p) => {
      const mine = Object.entries(v.props)
        .map(([iStr, st]) => ({ i: Number(iStr), st }))
        .filter(({ st }) => st.owner === p.id)
      const dots = STREET_GROUPS.map((g) => {
        const set = groupIndices(g)
        const n = mine.filter(({ i }) => {
          const sp = BOARD[i]
          return isStreet(sp) && sp.group === g
        }).length
        return `<span class="sdot${n > 0 ? ' on' : ''}${n === set.length ? ' full' : ''}" style="--gc:${GROUP_COLORS[g]}${n > 0 ? `;color:${inkOn(GROUP_COLORS[g])}` : ''}">${n}/${set.length}</span>`
      }).join('')
      const marks =
        (mine.some(({ i }) => BOARD[i].kind === 'rail') ? '<span class="smark">🚂</span>' : '') +
        (mine.some(({ i }) => BOARD[i].kind === 'utility') ? '<span class="smark">💡</span>' : '') +
        (() => {
          const houses = mine.reduce((n, { st }) => n + st.houses, 0)
          return houses > 0 ? `<span class="smark">🏠×${houses}</span>` : ''
        })()
      const breakdown = over
        ? (() => {
            const w = finalWorth(v, p.id)
            const trophy = winSet.has(p.id) ? ' 🏆' : ''
            return `<span class="sworth${winSet.has(p.id) ? ' win' : ''}">${trophy}worth $${w.total}${p.bankrupt ? ' — bankrupt' : ` — cash $${w.cash} · deeds $${w.deeds} · buildings $${w.buildings}`}</span>`
          })()
        : ''
      return `<div class="srow${p.bankrupt ? ' dead' : ''}${over && winSet.has(p.id) ? ' crowned-row' : ''}" style="--c:${p.color}">
        <span class="sdots">${dots}</span>
        <span class="st">${avathumb(p).trim()}</span>
        <span class="sn">${esc(p.name)}</span>
        ${marks ? `<span class="smarks">${marks}</span>` : ''}
        <span class="sc">$${p.cash}</span>
        ${breakdown}
      </div>`
    })
    .join('')
  el.innerHTML = `<div class="shead">${over ? 'FINAL STANDINGS' : 'HOLDINGS'}</div>${rows}`
  el.classList.toggle('final', !!over)
}

// The decision-clock line — who the game waits on, honestly: with the
// live countdown ONLY when a clock is armed, never a faked one when the
// host timer is off. Auctions wait on everyone. It rides WITH the ticker
// family (NOT .cornerctl — the fixed-flex-column ruling stands).
function waitLineHTML(v: HostView): string {
  const w = v.waitingOn
  if (!w || v.phase === 'GAME_OVER') return ''
  const name = w.playerId != null ? (v.players.find((p) => p.id === w.playerId)?.name ?? 'someone') : null
  const who = name != null ? esc(name) : 'everyone'
  const clock = v.deadline != null ? ' — <b class="cdval"></b>' : ''
  return `<span class="t wait"${v.deadline != null ? ` id="tvWait" data-until="${v.deadline}"` : ''}>Waiting on ${who}${clock}</span>`
}

// The TV's live countdown tail — updates the armed clock in place
// (pushes rebuild the line; between pushes it ticks).
setInterval(() => {
  const el = document.getElementById('tvWait')
  if (!el) return
  const until = Number(el.dataset.until ?? 0)
  const rem = Math.max(0, Math.ceil((until - Date.now()) / 1000))
  const b = el.querySelector('.cdval') as HTMLElement | null
  if (b) b.textContent = `${Math.floor(rem / 60)}:${String(rem % 60).padStart(2, '0')}`
  el.classList.toggle('urgent', rem <= 10)
}, 250)

function updateTicker(v: HostView): void {
  const el = document.getElementById('ticker')
  if (!el) return
  const wait = waitLineHTML(v)
  // While a drawn card is in play, the bottom bar carries the whole story:
  // "Chance said: …" plus the landed property as a chip — price when
  // unowned, the live rent due when owned (never on a mortgaged deed).
  if (v.pendingCard) {
    const isChest = v.pendingCard.deck === 'chest'
    let propHTML = ''
    if (v.lastLanded && v.lastLanded.playerId === v.currentPlayerId) {
      const i = v.lastLanded.space
      const sp = BOARD[i]
      const st = v.props[i]
      let value: string | undefined
      if ('price' in sp && st) {
        if (st.owner) value = st.mortgaged || st.owner === v.currentPlayerId ? undefined : `$${rentFor(v, i, v.dice ? v.dice[0] + v.dice[1] : 7)}`
        else value = `$${sp.price}`
      }
      propHTML = deedChip(v, i, { value })
    }
    el.innerHTML = `${wait}<span class="t">${isChest ? 'Community Chest' : 'Chance'} said: ${esc(v.pendingCard.text)}</span>${propHTML}`
    return
  }
  const last = v.log[v.log.length - 1]
  el.innerHTML = `${wait}${last ? `<span class="t ${last.kind}">${esc(last.text)}</span>` : ''}`
}

// Spotlight: what the active piece just landed on — the full deed with
// only the live row (an owned-and-mortgaged deed shows the full dimmed,
// hatched ladder under the MORTGAGED stamp; an unowned one shows its one
// marked Rent row). Non-property spaces keep a one-line card.
function landedCard(v: HostView): string {
  if (!v.lastLanded || v.lastLanded.playerId !== v.currentPlayerId) return ''
  const i = v.lastLanded.space
  const sp = BOARD[i]
  if ('price' in sp) return deedFull(v, i, avathumb, 'live')
  let info = ''
  if (sp.kind === 'chance' || sp.kind === 'chest') info = 'card space'
  else if (sp.kind === 'tax') info = sp.percent ? 'pay $200 or 10% of worth' : `pay $${sp.flat}`
  else if (sp.kind === 'go') info = 'collect $200'
  else if (sp.kind === 'jail') info = 'just visiting'
  if (!info) return ''
  return `<div class="landed"><div class="l-owner unown">${info}</div></div>`
}

// ── 3D dice cubes ──

const FACE_END: Record<number, [number, number]> = {
  // value → final rotateX/rotateY (full turns + the face's orientation)
  1: [720, 1080],
  2: [720, 990],
  3: [630, 1080],
  4: [810, 1080],
  5: [720, 1170],
  6: [720, 1260],
}

function dieHTML(value: number, tilt: number): string {
  let faces = ''
  for (let f = 1; f <= 6; f++) {
    const pips: Record<number, string> = {
      1: 'c',
      2: 'n s',
      3: 'n c s',
      4: 'n e w s',
      5: 'n e c w s',
      6: 'n m w e x s',
    }
    const pipSpans = pips[f]
      .split(' ')
      .map((cls) => `<span class="pip ${cls}"></span>`)
      .join('')
    faces += `<div class="f f${f} pips-${f}">${pipSpans}</div>`
  }
  const [rx, ry] = FACE_END[value] ?? FACE_END[1]
  return `<div class="die" data-final="rotateX(${rx}deg) rotateY(${ry}deg)" style="transform:rotateX(0deg) rotateY(0deg) translateX(${tilt}vh)">${faces}</div>`
}

function kickDiceAnimation(): void {
  document.querySelectorAll('.die').forEach((d) => {
    const final = (d as HTMLElement).dataset.final
    if (!final) return
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        ;(d as HTMLElement).style.transform = final
      }),
    )
  })
}

// ── center overlay ──

function updateCenter(v: HostView): void {
  const el = document.getElementById('center')
  if (!el) return

  if (v.phase === 'GAME_OVER' || v.winner) {
    // Shared wins (worth ties) name every winner; the single-winner
    // display every existing screen knows stays byte-identical below.
    const winners = v.winners ?? (v.winner ? [v.winner] : [])
    const names = winners.map((id) => v.players.find((p) => p.id === id)?.name ?? '').filter(Boolean)
    if (names.length > 1) {
      el.innerHTML = `<div class="winner"><div class="wname">${names.map(esc).join(' & ')} share the win!</div><div class="wsub">TIED ON WORTH — MONOPOLY PARTY</div></div>`
    } else {
      const winner = v.players.find((p) => p.id === v.winner)
      el.innerHTML = winner
        ? `<div class="winner"><div class="wname">${esc(winner.name)} wins!</div><div class="wsub">MONOPOLY PARTY</div></div>`
        : `<div class="winner"><div class="wname">everyone is bankrupt</div></div>`
    }
    el.classList.add('gameover')
    return
  }
  el.classList.remove('gameover')

  // someone landed on a card space — the TV prompts while their phone reveals
  if (v.pendingCardDraw) {
    const isChest = v.pendingCardDraw.deck === 'chest'
    const drawer = v.players.find((p) => p.id === v.pendingCardDraw?.player)
    el.innerHTML = `
      <div class="cardprompt">
        <div class="cp-icon">${isChest
          ? '<div class="chestwrap closed"><div class="chestlid"></div><div class="chestlock"></div><div class="chestbase"></div></div>'
          : '<div class="wheelwrap waiting"><div class="wheeldisc"></div><div class="wheelhub"></div><div class="wheelpointer"></div></div>'}</div>
        <div class="cp-title">${esc(drawer?.name ?? '')} landed on ${isChest ? 'Community Chest' : 'Chance'}</div>
        <div class="cp-sub">${isChest ? 'Open the chest' : 'Spin the wheel'} on ${esc(drawer?.name ?? '')}'s phone</div>
      </div>`
    return
  }

  // an arrest has been announced — the whole table sees who and why while
  // the arrested player's phone shows the Go to Jail button (30s clock).
  // (If the jail came from a card, the wheel reveal finishes first.)
  if (v.pendingJail && !(v.pendingCard && Date.now() < revealUntil)) {
    const arrested = v.players.find((p) => p.id === v.pendingJail?.player)
    const reason = v.pendingJail.reason === 'space'
      ? 'landed on Go To Jail'
      : v.pendingJail.reason === 'card'
        ? 'the card says: Go directly to Jail'
        : 'rolled three doubles in a row'
    el.innerHTML = `
      <div class="cardprompt jailprompt">
        <div class="cp-title">${avathumb(arrested)}${esc(arrested?.name ?? '')} is under arrest</div>
        <div class="cp-sub">${esc(arrested?.name ?? '')} ${reason}</div>
        <div class="cp-sub">Tap "Go to Jail" on ${esc(arrested?.name ?? '')}'s phone</div>
      </div>`
    return
  }

  if (v.phase === 'AUCTION' && v.auction) {
    const bidder = v.players.find((p) => p.id === v.auction?.bidder)
    const passing = v.auction.passed.length
    const total = v.players.filter((p) => !p.bankrupt).length
    el.innerHTML = `
      <div class="auction">
        <div class="a-title">AUCTION</div>
        ${deedFull(v, v.auction.space, avathumb, 'live')}
        <div class="a-bid">$${v.auction.bid}</div>
        <div class="a-bidder">${v.auction.bidder ? `high bidder: ${avathumb(bidder)}${esc(bidder?.name ?? '')}` : 'no bids yet'}</div>
        <div class="a-count">${passing}/${total - 1} players passed</div>
      </div>`
    return
  }

  if (v.debt) {
    const debtor = v.players.find((p) => p.id === v.debt?.debtor)
    const creditor = v.debt.creditor ? v.players.find((p) => p.id === v.debt?.creditor) : null
    const name = esc(debtor?.name ?? '')
    // The subline is affordability-aware: with cash in hand it's a tap away,
    // only a short wallet is actually raising funds.
    const affordable = debtor != null && debtor.cash >= v.debt.amount
    const dq = v.debtQueue || []
    const relayLine =
      dq.length > 0
        ? `<div class="sub">PAYING UP — ${name} pays ${creditor ? esc(creditor.name) : 'the bank'} $${v.debt.amount} (${1 + dq.filter((d) => d.creditor === v.debt?.creditor).length} of ${1 + dq.length} left)</div>`
        : ''
    el.innerHTML = `
      <div class="banner debt">${name} owes $${v.debt.amount} to ${creditor ? esc(creditor.name) : 'the bank'}</div>
      <div class="sub">${affordable ? `One tap on ${name}'s phone to pay` : `${name} is raising funds — selling houses, mortgaging…`}</div>
      ${relayLine}`
    return
  }

  if (v.pendingCard) {
    // The reveal (chest opening / wheel spinning) owns the center only for
    // its animation window — then the live turn display takes over so the
    // stroll to the destination and the landed spotlight are visible.
    if (Date.now() < revealUntil) {
      const isChest = v.pendingCard.deck === 'chest'
      const anim = isChest ? 'revealcard' : 'wheelcard'
      el.innerHTML = `
        <div class="cardbox3d">
          ${isChest
            ? '<div class="chestwrap"><div class="chestlid"></div><div class="chestlock"></div><div class="chestbase"></div></div>'
            : '<div class="wheelwrap"><div class="wheeldisc"></div><div class="wheelhub"></div><div class="wheelpointer"></div></div>'}
          <div class="${anim}">${cardFace(v.pendingCard, tvEffectLine || undefined)}</div>
        </div>
        ${landedCard(v)}`
      return
    }
    // reveal finished: fall through to the turn display below
  }

  // Default state: the center of the screen belongs to the 3D scene —
  // the piece strolling, the camera riding along. Turn info lives in the
  // top strip; landed info in the queue column; dice in the side box.
  el.innerHTML = ''
}

// ── god console ──

const TIMERS: Array<[string, number]> = [
  ['Off', 0],
  ['1 min', 60_000],
  ['2 min', 120_000],
  ['5 min', 300_000],
  ['10 min', 600_000],
]

// Game-length presets (the worth victory). Standard 35 is the server's
// default for new rooms; Classic is uncapped, labelled as such.
const ROUND_CAPS: Array<[string, number]> = [
  ['Quick · 20 rounds', 20],
  ['Standard · 35 rounds', 35],
  ['Classic · no cap', 0],
]

function updateGodPanel(v: HostView): void {
  const el = document.getElementById('godpanel')
  if (!el) return
  const cur = v.players.find((p) => p.id === v.currentPlayerId)
  const timerChips = TIMERS.map(
    ([label, ms]) => `<button class="chip ${v.turnTimeoutMs === ms ? 'sel' : ''}" data-god='{"cmd":"setTimer","ms":${ms}}'>${label}</button>`,
  ).join('')
  const playerRows = v.players
    .map(
      (p) => `
    <div class="gp-player" style="--c:${p.color}">
      <div class="gp-pname">${avathumb(p)}${esc(p.name)} — $${p.cash}${p.bankrupt ? ' (bankrupt)' : ''}${p.jail ? ' · in jail' : ''}</div>
      <div class="gp-chips">
        <button class="tiny" data-god='{"cmd":"setCash","playerId":"${p.id}","amount":${Math.max(0, p.cash - 100)}}'>-$100</button>
        <button class="tiny" data-god='{"cmd":"setCash","playerId":"${p.id}","amount":${p.cash + 100}}'>+$100</button>
        <button class="tiny" data-god='{"cmd":"setCash","playerId":"${p.id}","amount":${p.cash + 500}}'>+$500</button>
        <button class="tiny" data-god='{"cmd":"promptCash","playerId":"${p.id}"}'>Set...</button>
        ${v.phase !== 'GAME_OVER' && !p.bankrupt ? `<button class="tiny kickbtn"${godKickPending === p.id ? ' data-armed="true"' : ''} data-god='{"cmd":"kick","playerId":"${p.id}"}'>${godKickPending === p.id ? 'Really kick?' : 'Kick'}</button>` : ''}
      </div>
      <div class="gp-chips">
        <button class="tiny" data-god='{"cmd":"setPos","playerId":"${p.id}","pos":${(p.pos + 39) % 40}}'>&#9664;</button>
        <span class="gp-pos">space ${p.pos}</span>
        <button class="tiny" data-god='{"cmd":"setPos","playerId":"${p.id}","pos":${(p.pos + 1) % 40}}'>&#9654;</button>
        <button class="tiny" data-god='{"cmd":"setPos","playerId":"${p.id}","pos":${p.pos},"jail":${!p.jail}}'>${p.jail ? 'Release' : 'Jail'}</button>
        <button class="tiny" data-god='{"cmd":"promptPos","playerId":"${p.id}"}'>Move...</button>
      </div>
    </div>`,
    )
    .join('')

  const propRows = Object.entries(v.props)
    .map(([iStr, st]) => ({ i: Number(iStr), st }))
    .sort((a, b) => a.i - b.i)
    .map(({ i, st }) => {
      const sp = BOARD[i]
      const owner = st.owner ? v.players.find((p) => p.id === st.owner) : null
      const open = godPropSpace === i
      const isStreetSpace = 'price' in sp && sp.kind === 'street'
      return `<div class="gp-prop">
      <button class="gp-propname" data-god='{"cmd":"propToggle","space":${i}}'>${esc(sp.name)} <span style="color:${owner?.color ?? 'var(--dim)'}">· ${owner ? esc(owner.name) : 'Bank'}</span>${st.houses > 0 ? ` · ${st.houses === 5 ? 'hotel' : `${st.houses}h`}` : ''}${st.mortgaged ? ' · mtg' : ''}</button>
      ${open ? `
        <div class="gp-chips">
          <button class="tiny" data-god='{"cmd":"setProperty","space":${i},"owner":null}'>Bank</button>
          ${v.players.map((p) => `<button class="tiny" data-god='{"cmd":"setProperty","space":${i},"owner":"${p.id}"}'>${avathumb(p)}${esc(p.name)}</button>`).join('')}
        </div>
        ${isStreetSpace ? `
        <div class="gp-chips">
          <button class="tiny" data-god='{"cmd":"setHouses","space":${i},"count":${Math.max(0, st.houses - 1)}}'>-house</button>
          <span class="gp-pos">${st.houses === 5 ? 'hotel' : `${st.houses} house(s)`}</span>
          <button class="tiny" data-god='{"cmd":"setHouses","space":${i},"count":${Math.min(5, st.houses + 1)}}'>+house</button>
        </div>` : ''}
        <div class="gp-chips">
          <button class="tiny" data-god='{"cmd":"setMortgaged","space":${i},"mortgaged":${!st.mortgaged}}'>${st.mortgaged ? 'Lift mortgage' : 'Mortgage'}</button>
        </div>` : ''}
    </div>`
    })
    .join('')

  el.innerHTML = `
    <div class="gp-head">GOD CONSOLE <span class="gp-status">${esc(godStatus)}</span></div>
    ${v.phase !== 'GAME_OVER' ? `
    <div class="gp-sec">TURN — ${cur ? esc(cur.name) : '—'}</div>
    <div class="gp-chips">
      <button data-god='{"cmd":"skipTurn"}'>Skip turn</button>
      <button data-god='{"cmd":"replayTurn"}'>Replay current</button>
    </div>
    <div class="gp-chips">${v.players
      .filter((p) => !p.bankrupt)
      .map((p) => `<button class="chip" data-god='{"cmd":"replayTurn","playerId":"${p.id}"}'>Turn &#8594; ${avathumb(p)}${esc(p.name)}</button>`)
      .join('')}</div>
    <div class="gp-sec">FORCE REVEAL</div>
    <div class="gp-chips">
      <button data-god='{"cmd":"forceDraw","deck":"chest"}'>Community Chest</button>
      <button data-god='{"cmd":"forceDraw","deck":"chance"}'>Chance</button>
    </div>` : ''}
    <div class="gp-sec">DECISION TIMER</div>
    <div class="gp-chips">${timerChips}</div>
    <div class="gp-sec">PLAYERS</div>
    ${playerRows}
    <div class="gp-sec">PROPERTIES</div>
    <div class="gp-proplist">${propRows}</div>
    <div class="gp-sec">SNAPSHOT</div>
    <div class="gp-chips">
      <button data-god='{"cmd":"export"}'>Export JSON</button>
      <button id="godImportBtn">Import JSON</button>
      <button data-god='{"cmd":"endGame"}'>End game</button>
    </div>`
}

function downloadSnapshot(snap: unknown): void {
  const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `monopoly-${view?.code ?? 'room'}-turn${view?.turn ?? 0}.json`
  a.click()
  URL.revokeObjectURL(a.href)
}

function doImport(): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = '.json,application/json'
  input.onchange = () => {
    const file = input.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      try {
        const json: unknown = JSON.parse(String(reader.result))
        sendGod({ cmd: 'import', json })
      } catch {
        godStatus = 'That file is not valid JSON'
        render()
      }
    }
    reader.readAsText(file)
  }
  input.click()
}

$app.addEventListener('click', (ev) => {
  const el = (ev.target as HTMLElement).closest('[data-god], #godImportBtn') as HTMLElement | null
  if (!el) return
  if (el.id === 'godImportBtn') {
    doImport()
    return
  }
  const args = JSON.parse(el.dataset.god ?? '{}') as Record<string, unknown>
  if (args.cmd === 'promptCash') {
    const n = Number(window.prompt('Set cash to...', '0') ?? Number.NaN)
    if (Number.isFinite(n)) {
      sendGod({ cmd: 'setCash', playerId: args.playerId, amount: Math.max(0, Math.floor(n)) })
    }
    return
  }
  if (args.cmd === 'promptPos') {
    const n = Number(window.prompt('Move to space (0-39)...', '0') ?? Number.NaN)
    if (Number.isFinite(n)) {
      sendGod({ cmd: 'setPos', playerId: args.playerId, pos: Math.max(0, Math.min(39, Math.floor(n))) })
    }
    return
  }
  if (args.cmd === 'export') {
    sendGod({ cmd: 'export' }, (res) => {
      if (res.ok && res.snapshot) downloadSnapshot(res.snapshot)
      else {
        godStatus = String(res.error ?? 'Export failed')
        render()
      }
    })
    return
  }
  if (args.cmd === 'propToggle') {
    godPropSpace = godPropSpace === Number(args.space) ? null : Number(args.space)
    render()
    return
  }
  if (args.cmd === 'kick') {
    const pid = String(args.playerId ?? '')
    // Two-tap confirm, mirroring the phone's pattern: the first tap arms
    // the row ("Really kick?"), the second sends. Once the kick lands the
    // row re-renders bankrupt and the button is gone.
    if (godKickPending !== pid) {
      godKickPending = pid
      render()
      return
    }
    godKickPending = null
    sendGod({ cmd: 'kick', playerId: pid })
    return
  }
  sendGod(args)
})

render()

