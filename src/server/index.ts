// ── Monopoly Party server ──
// Serves the TV app at / and the phone app at /join, and speaks Socket.IO.
// Binds 0.0.0.0 so phones on the same Wi-Fi can connect; deploy-ready behind
// any reverse proxy. The join URL is never baked in at build time: set
// PUBLIC_URL (e.g. https://monopoly.example.com) behind a tunnel/proxy, or
// the host screen advertises the machine's LAN address. For a short-lived
// public instance, PARTY_KEY gates every page and socket (see README).

import express, { type ErrorRequestHandler } from 'express'
import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { attach, flushSnapshots, type WsGate } from './rooms.js'
import { CODE_RE } from '../shared/codes.js'

const PORT = Number(process.env.PORT ?? 3000)

// Public origin for links the host screen hands out to phones. Behind a tunnel
// or reverse proxy the machine's LAN address is unreachable from the table, so
// the deployer sets this instead. Accepts a bare host and assumes https.
const PUBLIC_URL = (() => {
  const raw = process.env.PUBLIC_URL?.trim()
  if (!raw) return ''
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  return withScheme.replace(/\/+$/, '')
})()

// Shared-secret gate for short-lived public instances. Unset (local play),
// every request passes as before. When set, `?key=<PARTY_KEY>` mints a
// session cookie so it is typed once per device, and the QR/join links
// embed the key so phones that scan them never type anything.
const PARTY_KEY = process.env.PARTY_KEY?.trim() ?? ''
const KEY_COOKIE = 'mp_party_key'

function keyMatches(candidate: unknown): boolean {
  if (!PARTY_KEY || typeof candidate !== 'string' || !candidate) return false
  const a = Buffer.from(candidate)
  const b = Buffer.from(PARTY_KEY)
  return a.length === b.length && timingSafeEqual(a, b)
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of header?.split(';') ?? []) {
    const i = part.indexOf('=')
    if (i > 0) {
      const k = part.slice(0, i).trim()
      const raw = part.slice(i + 1).trim()
      // A foreign app's malformed cookie value (bad %-escape) must never be
      // able to crash the process — keep the raw string if it won't decode.
      try {
        out[k] = decodeURIComponent(raw)
      } catch {
        out[k] = raw
      }
    }
  }
  return out
}

// Basic auth accepts any username with the party key as the password (kept as
// the desktop/curl fallback); `Authorization: Bearer <key>` also works.
function headerCredential(header: string | undefined): string | null {
  if (!header) return null
  if (header.startsWith('Bearer ')) return header.slice(7)
  if (!header.startsWith('Basic ')) return null
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const i = decoded.indexOf(':')
  return i < 0 ? null : decoded.slice(i + 1)
}

// Behind a proxy the socket address is the proxy itself; trust the edge
// headers (CF-Connecting-IP is authoritative; last XFF entry is the hop
// closest to us) so AUTHFAIL lines carry the real client for fail2ban.
function clientIp(headers: IncomingHttpHeaders, remote: string | undefined): string {
  const cf = headers['cf-connecting-ip']
  if (typeof cf === 'string' && cf.trim()) return cf.trim()
  const xff = headers['x-forwarded-for']
  if (typeof xff === 'string') {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
  }
  return remote ?? '?'
}

const app = express()
app.use(express.json()) // /api/rooms reads a JSON body (the §10 game param)

// HTTP gate: pages and bundles. WebSocket upgrades never pass through
// express, so the socket side is guarded separately below (the /ws
// upgrade gate).
if (PARTY_KEY) {
  app.use((req, res, next) => {
    try {
      if (keyMatches(req.query.key)) {
        const secure = req.secure || req.headers['x-forwarded-proto'] === 'https'
        res.append(
          'Set-Cookie',
          `${KEY_COOKIE}=${encodeURIComponent(PARTY_KEY)}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
        )
        return next()
      }
      if (keyMatches(parseCookies(req.headers.cookie)[KEY_COOKIE])) return next()
      if (keyMatches(headerCredential(req.headers.authorization))) return next()
      console.log(`AUTHFAIL ip=${clientIp(req.headers, req.socket.remoteAddress)} path=${req.url}`)
      res.set('WWW-Authenticate', 'Basic realm="Monopoly Party", charset="UTF-8"')
      res.status(401).send(
        'Private party server. Open the share link that includes ?key=…, ' +
          'or sign in with any username and the party key as the password.',
      )
    } catch (e) {
      // Fail closed, and never leak a stack trace to the client.
      console.error('[gate] express auth check threw:', e)
      res.status(500).send('Server error')
    }
  })
}
const pub = path.resolve('public')
// The hashed pipeline: HTML is the deploy's atomic pointer swap and is
// never cached; every content-hashed artifact is immutable forever
// (the hash IS the version — the hash pipeline lives in
// scripts/build-clients.mjs; on the CF host the same split rides the
// public/_headers file).
app.get(['/', '/join', '/simulate'], (_q, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})
app.get(/^\/(host|controller|sim|deed)-[0-9a-f]{10}\.(js|css)$/, (_q, res, next) => {
  res.set('Cache-Control', 'public, max-age=31536000, immutable')
  next()
})
// Build id, minted at build time (scripts/build-clients.mjs writes both the
// esbuild define into the client bundles and this file). Read per request —
// a few tiny FS reads a minute are free, and a files-swapped-without-restart
// deploy still flips instantly. Gated like every other route; clients
// compare their baked id against this and prompt to refresh on inequality.
const BUILD_ID_FILE = fileURLToPath(new URL('../../dist/build-id.json', import.meta.url))
function currentBuildId(): string {
  try {
    const raw = JSON.parse(readFileSync(BUILD_ID_FILE, 'utf8')) as { id?: unknown }
    return typeof raw.id === 'string' ? raw.id : ''
  } catch {
    return ''
  }
}
app.get('/version', (_q, res) => {
  res.set('Cache-Control', 'no-store')
  res.json({ id: currentBuildId() })
})
// Room creation over HTTP (parity with the Cloudflare gateway's
// POST /api/rooms): the TV mints its room here, then dials /ws/CODE and
// claims it with room:hostJoin. The per-socket counters of the legacy
// room:create event don't apply to an anonymous POST — the party gate
// owns abuse on this host.
app.post('/api/rooms', (req, res) => {
  // §10 parity: the tenant is explicit and validated (one game on this
  // host — anything else is a 400, never a silent default).
  const game = (req.body as { game?: unknown } | undefined)?.game
  if (game != null && game !== 'monopoly') {
    res.set('Cache-Control', 'no-store')
    return res.status(400).json({ ok: false, error: 'Unknown game' })
  }
  const room = roomsApi.mint()
  if (!room) {
    res.set('Cache-Control', 'no-store')
    return res.status(503).json({ ok: false, error: 'Server is full — try again in a few minutes' })
  }
  res.set('Cache-Control', 'no-store')
  res.json({ ok: true, code: room.code, hostToken: room.hostToken, urls: joinUrls(room.code) })
})
// The client's boot config (Turnstile lives on the Cloudflare host; the
// Node party gate is the door here).
app.get('/api/config', (_q, res) => {
  res.set('Cache-Control', 'no-store')
  res.json({ turnstileSitekey: null, wsHost: null })
})
// The agnostic join's parity question (§10): is a code live? This host
// serves one game, so the answer is existence + game: 'monopoly'.
app.get('/api/rooms/lookup', (req, res) => {
  res.set('Cache-Control', 'no-store')
  const code = String(req.query.code ?? '').toUpperCase()
  if (!CODE_RE.test(code) || !roomsApi.lookup(code)) return res.status(404).json({ ok: false })
  res.json({ ok: true, game: 'monopoly' })
})
app.use(express.static(pub))
// ── The §10 path map (parity with the CF gateway): the root is the
// game browser; each game under its own prefix. Trailing-slash tolerant
// (the UI council's NICE): /monopoly/ behaves as /monopoly. The stale
// TV bookmark (?room=CODE) is rescued server-side at the root — the
// Director overruled the browser-page note: a live party's screen goes
// back to its tenant, unknown codes land on the TV landing's own
// honest status. ──
const ENTRIES: Record<string, string> = {
  '/': 'browser.html',
  '/monopoly': 'host.html',
  '/monopoly/join': 'controller.html',
  '/monopoly/simulate': 'sim.html',
}
app.get(['/', '/monopoly', '/monopoly/', '/monopoly/join', '/monopoly/simulate'], (req, res) => {
  if (req.path === '/' && typeof req.query.room === 'string' && req.query.room) {
    res.set('Cache-Control', 'no-store')
    const search = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''
    return res.redirect(302, `/monopoly${search}`)
  }
  const key = ENTRIES[req.path] ?? ENTRIES[req.path.replace(/\/$/, '') ?? ''] ?? 'browser.html'
  res.set('Cache-Control', 'no-store')
  res.sendFile(path.join(pub, key))
})
// ── The agnostic join (§10): 302 to the default tenant's controller,
// the WHOLE query forwarded (this host's ?key= must survive the hop),
// no-store, never 301 (a released code can be re-minted later). ──
app.get('/join', (req, res) => {
  res.set('Cache-Control', 'no-store')
  const search = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''
  res.redirect(302, `/monopoly/join${search}`)
})

// Last-resort error handler: log the details server-side, show the client a
// plain message — express's default page leaks stack traces.
app.use(((err, _req, res, next) => {
  console.error('[http] request failed:', err)
  if (res.headersSent) return next(err)
  res.status(500).send('Server error')
}) as ErrorRequestHandler)

const http = createServer(app)

// WS gate: browsers carry the cookie minted by the page load on the
// upgrade; raw clients (the suites) may use ?key=. The adapter refuses
// the upgrade itself — nothing behind it is ever reachable ungated, and
// a malformed cookie from any other app on the domain still cannot
// crash the process (fail closed inside the try).
const wsGate: WsGate | undefined = PARTY_KEY
  ? {
      check: (req: IncomingMessage): boolean => {
        try {
          const url = new URL(req.url ?? '/', 'http://localhost')
          if (keyMatches(url.searchParams.get('key'))) return true
          if (keyMatches(parseCookies(req.headers.cookie)[KEY_COOKIE])) return true
          if (keyMatches(headerCredential(req.headers.authorization))) return true
          return false
        } catch {
          return false
        }
      },
      ip: (req: IncomingMessage): string => clientIp(req.headers, req.socket.remoteAddress),
    }
  : undefined

function joinUrls(code?: string): string[] {
  // Advertised links carry the key: the QR code on the TV becomes a one-tap
  // sign-in for phones. The key is on the big screen anyway — it gates the
  // internet, not the room (room codes still do that). The room code rides
  // along too (?code=), so a scanned link prefills the join form; the gate
  // reads only req.query.key and ignores unknown params.
  const params: string[] = []
  if (PARTY_KEY) params.push(`key=${encodeURIComponent(PARTY_KEY)}`)
  if (code) params.push(`code=${encodeURIComponent(code)}`)
  const q = params.length > 0 ? `?${params.join('&')}` : ''
  if (PUBLIC_URL) return [`${PUBLIC_URL}/join${q}`]
  const urls: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) urls.push(`http://${ni.address}:${PORT}/join${q}`)
    }
  }
  return urls
}

const roomsApi = attach(http, joinUrls, path.resolve(process.env.SNAP_DIR ?? 'snapshots'), wsGate)

// A restart must not lose acknowledged moves: snapshot writes are batched
// over ~250ms, so flush whatever is pending before the process goes down.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    void flushSnapshots().finally(() => process.exit(0))
  })
}

http.listen(PORT, '0.0.0.0', () => {
  console.log('')
  console.log('  🎲 Monopoly Party')
  console.log(`  📺 TV / host:      ${PUBLIC_URL || `http://localhost:${PORT}`}`)
  const urls = joinUrls()
  if (urls.length > 0) {
    for (const u of urls) console.log(`  📱 Phones join at:  ${u}`)
  } else {
    console.log(`  📱 Phones join at:  http://<this machine's IP>:${PORT}/join`)
  }
  if (PUBLIC_URL) console.log(`  🖥  Local:          http://localhost:${PORT}`)
  if (PARTY_KEY) {
    console.log(`  🔑 Party gate ON — open:  ${PUBLIC_URL || `http://localhost:${PORT}`}/?key=<your PARTY_KEY>`)
  }
  console.log('')
})
