// ── The gateway worker: routes + assets, no state ──
// All game logic runs inside RoomDO (one per code). This worker:
//   - POST /api/rooms  — Turnstile-checked room creation: mint the code
//     at CodesDO (uniqueness), POST /init the fresh RoomDO, return the
//     host token. Replaces the room:create socket event.
//   - GET /ws/[CODE]   — the WS upgrade, forwarded to the room's DO. The
//     Origin allowlist rides along as a header; the DO enforces the
//     protocol window and the unknown-code minimal path.
//   - GET /version     — the build id baked at bundle time (the update
//     pill's comparison point).
//   - everything else  — the static site (public/, served by the assets
//     binding without invoking this script).
// Deploy: single worker ("monopoly-party"), party.anirudhmv.in +
// party-ws.anirudhmv.in custom domains at cutover; workers.dev staging
// before that.

import { CODE_RE } from '../shared/codes.js'
import { RoomDO } from './room.js'
import { CodesDO } from './codes.js'
import type { Env } from './env.js'

const WS_PATH = /^\/ws\/([A-Za-z0-9]+)$/

async function turnstileOk(env: Env, token: unknown, ip: string | null): Promise<boolean> {
  if (!env.TURNSTILE_SECRET) return true // staging: creation ungated
  if (typeof token !== 'string' || !token) return false
  try {
    const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token })
    if (ip) body.set('remoteip', ip)
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body })
    const verdict = (await res.json().catch(() => null)) as { success?: boolean } | null
    return verdict?.success === true
  } catch {
    return false // fail closed on a siteverify hiccup
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)

    // ── The client's boot config: the Turnstile sitekey when the
    // challenge is armed (null on ungated staging), and the dedicated WS
    // host when one is configured (null = dial same-origin). ──
    if (url.pathname === '/api/config') {
      return Response.json(
        { turnstileSitekey: env.TURNSTILE_SITE || null, wsHost: env.WS_HOST || null },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }

    // ── Room creation (the room:create successor) ──
    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { turnstileToken?: unknown; game?: unknown } | null
      // The tenant the room is minted for (validated against the
      // deployment's game list; unknown values 400 — never silently
      // defaulted, the gateway is where the platform's honesty lives).
      const game = body?.game
      if (game != null && (typeof game !== 'string' || game !== 'monopoly')) {
        return Response.json({ ok: false, error: 'Unknown game' }, { status: 400 })
      }
      const ip = req.headers.get('CF-Connecting-IP')
      if (!(await turnstileOk(env, body?.turnstileToken, ip))) {
        return Response.json({ ok: false, error: 'That human check did not pass — no room was created' }, { status: 403 })
      }
      // Mint the code at the uniqueness registry, then initialize the
      // room's DO. A 409 from /init (a retry landing on a live code)
      // re-mints; three strikes is a freak collision run.
      const codes = env.CODES.get(env.CODES.idFromName('codes'))
      for (let i = 0; i < 3; i++) {
        const mintRes = await codes.fetch('https://codes/mint', {
          method: 'POST',
          body: JSON.stringify({ game: 'monopoly' }),
        })
        const minted = (await mintRes.json().catch(() => null)) as { ok?: boolean; code?: string } | null
        if (!minted?.ok || !minted.code) break
        const stub = env.ROOMS.get(env.ROOMS.idFromName(minted.code))
        const initRes = await stub.fetch('https://room/init', {
          method: 'POST',
          body: JSON.stringify({ code: minted.code }),
        })
        if (initRes.status === 409) {
          await codes.fetch('https://codes/release', { method: 'POST', body: JSON.stringify({ code: minted.code }) })
          continue
        }
        // the DO's response is the ack the TV waits for
        return Response.json(await initRes.json(), { headers: { 'Cache-Control': 'no-store' } })
      }
      return Response.json({ ok: false, error: 'Server is full — try again in a few minutes' }, { status: 503 })
    }

    // ── The code's game: the agnostic join's question (§10) ──
    if (url.pathname === '/api/rooms/lookup') {
      const code = (url.searchParams.get('code') ?? '').toUpperCase()
      if (!CODE_RE.test(code)) return Response.json({ ok: false }, { status: 404 })
      const codes = env.CODES.get(env.CODES.idFromName('codes'))
      return codes.fetch(`https://codes/lookup?code=${code}`)
    }

    // ── The agnostic join (§10): /join?code=X resolves the code's game
    // and 302s to that game's controller with the code prefilled.
    // Council rules, all three seats: the WHOLE query is forwarded (the
    // gated Node host's ?key= rides along); 302 not 301 with no-store (a
    // released code can be re-minted for a different game later); a
    // lookup miss falls through to the default tenant — the controller's
    // own dead-code handling is the honest message, no error page; and
    // /join with no code lands on the default game's join form (the
    // typed-URL habit keeps working, stored sessions keep rejoining). ──
    if (url.pathname === '/join') {
      const target = url.searchParams.has('code') ? `/monopoly/join${url.search}` : `/monopoly/join`
      return new Response(null, { status: 302, headers: { Location: target, 'Cache-Control': 'no-store' } })
    }

    // ── The stale TV bookmark rescue (§10.3, Director-overruled): the
    // root is the game browser now, but a TV's stored ?room=CODE link is
    // a live party's screen — the server hands it back to the tenant,
    // where dialAttach reclaims the host seat exactly as a same-path
    // reload. Unknown codes land on the TV landing's own honest status. ──
    if (url.pathname === '/' && url.searchParams.has('room')) {
      return new Response(null, {
        status: 302,
        headers: { Location: `/monopoly${url.search}`, 'Cache-Control': 'no-store' },
      })
    }

    // ── The WS gateway ──
    const wsMatch = WS_PATH.exec(url.pathname)
    if (wsMatch) {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 })
      const code = wsMatch[1].toUpperCase()
      if (!CODE_RE.test(code)) return new Response('Bad room code', { status: 400 })
      // The Origin allowlist: the pages host, the ws host, and the
      // workers.dev host of this deployment. Non-browser clients send
      // no Origin and pass (the code IS the credential).
      const origin = req.headers.get('Origin')
      if (origin) {
        const allowed = new Set<string>()
        if (env.PAGE_HOST) allowed.add(`https://${env.PAGE_HOST}`)
        // this request's own origin (https in production; the plain-http
        // origin under `wrangler dev`, where a browser was refused 403)
        allowed.add(url.origin)
        if (!allowed.has(origin)) return new Response('Bad origin', { status: 403 })
      }
      // One tenant today: the monopoly RoomDO is the direct route. The
      // §10 game-resolution seam (lookup at the handshake + per-game DO
      // dispatch) ships when a second game has a name — deferred by the
      // Director's scope ruling, the DO's own 4404 stays the unknown-code
      // guard in the meantime.
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req)
    }

    // ── Build id (the update pill's comparison) ──
    if (url.pathname === '/version') {
      return Response.json({ id: env.BUILD }, { headers: { 'Cache-Control': 'no-store' } })
    }

    // ── The static site (§10's path map: the root is the game browser,
    // each game under its own prefix). The targets are the EXTENSIONLESS
    // asset paths on purpose (the incoming branch's fix, kept verbatim in
    // spirit): the assets binding's default html_handling answers
    // "/controller.html" with a 307 to "/controller" built from the
    // REWRITTEN URL — so a .html target loses the query (the live
    // regression: every QR join link and TV mirror bookmark landed
    // empty). "/controller" is served 200 in place, the address bar
    // keeps the original path, and the query is carried along. ──
    const ENTRIES: Record<string, string> = {
      '/': '/browser',
      '/monopoly': '/host',
      '/monopoly/join': '/controller',
      '/monopoly/simulate': '/sim',
    }
    const entry = ENTRIES[url.pathname]
    if (entry) return env.ASSETS.fetch(new Request(new URL(entry + url.search, url), req))
    return env.ASSETS.fetch(req)
  },
}

export { RoomDO, CodesDO }
