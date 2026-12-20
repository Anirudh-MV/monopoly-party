// ── CodesDO: the platform's code registry ──
// Council finding F11: a DO is NAMED by its room code, so a collision
// doesn't fail the mint — it lands the second party's clients in the
// first party's live room. A cross-table view of live codes has no home
// inside a RoomDO, so the gateway owns uniqueness: every code is
// minted HERE (INSERT OR IGNORE — atomic, no TOCTOU) and released when
// its room expires or resets. Room creation (the /api/rooms route) and
// the in-DO reset handoff both come through this one registry.
//
// §10 (multi-game): the registry is the PLATFORM SPINE. Every code
// carries the game it was minted for (default `monopoly` — the schema
// migration back-fills existing rows), and /lookup answers the
// game-agnostic join: code → game. One code space serves every tenant.

import { DurableObject } from 'cloudflare:workers'
import { CODE_CHARS, CODE_LEN } from '../shared/codes.js'
import type { Env } from './env.js'

// The games this deployment serves. One today; a second entry is the
// whole process for onboarding game #2 (a card on the browser page, a
// DO class, and a name here).
const GAMES = new Set(['monopoly'])
const DEFAULT_GAME = 'monopoly'

export class CodesDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    void ctx.blockConcurrencyWhile(async () => {
      await ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, at INTEGER)')
      // The §10 migration: pre-multi-game rows lack the game column —
      // CREATE IF NOT EXISTS will not add it, and every live room would
      // 404 its own lookups without this. Guarded: the ALTER throws once
      // (duplicate column) and is silently a no-op afterwards.
      try {
        await ctx.storage.sql.exec("ALTER TABLE codes ADD COLUMN game TEXT DEFAULT 'monopoly'")
      } catch {
        /* column exists — the normal second-boot path */
      }
    })
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/mint' && req.method === 'POST') {
      // The room's timer/cap preferences ride the mint (the reset
      // handoff keeps them, matching the Node adapter's resetRoom).
      const body = (await req.json().catch(() => null)) as {
        turnTimeoutMs?: unknown
        roundsCap?: unknown
        game?: unknown
      } | null
      const turnTimeoutMs =
        typeof body?.turnTimeoutMs === 'number' && Number.isInteger(body.turnTimeoutMs)
          ? Math.max(0, Math.min(3_600_000, body.turnTimeoutMs))
          : undefined
      const roundsCap =
        typeof body?.roundsCap === 'number' && Number.isInteger(body.roundsCap)
          ? Math.max(0, Math.min(999, body.roundsCap))
          : undefined
      // The tenant the room belongs to (validated; default monopoly).
      // This is the platform seam: the answer nobody consumes yet, kept
      // honest from day one.
      const game = typeof body?.game === 'string' && GAMES.has(body.game) ? body.game : DEFAULT_GAME
      // INSERT OR IGNORE + rowsWritten: the atomic claim. 24^5 ≈ 7.9M
      // codes — collisions are ~impossible at party scale; 5 tries is
      // belt-and-braces against a freak repeat.
      for (let i = 0; i < 5; i++) {
        let code = ''
        for (let j = 0; j < CODE_LEN; j++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]
        const res = this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO codes (code, at, game) VALUES (?, ?, ?)',
          code,
          Date.now(),
          game,
        )
        if (res.rowsWritten > 0) return Response.json({ ok: true, code, turnTimeoutMs, roundsCap, game })
      }
      return Response.json({ ok: false, error: 'code space exhausted' }, { status: 503 })
    }
    if (url.pathname === '/release' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { code?: unknown } | null
      if (typeof body?.code === 'string') {
        this.ctx.storage.sql.exec('DELETE FROM codes WHERE code = ?', body.code.toUpperCase())
      }
      return Response.json({ ok: true })
    }
    if (url.pathname === '/has' && req.method === 'GET') {
      const code = url.searchParams.get('code')?.toUpperCase() ?? ''
      const row = [...this.ctx.storage.sql.exec('SELECT code FROM codes WHERE code = ?', code)]
      return Response.json({ ok: true, live: row.length > 0 })
    }
    // The agnostic join's question: which game does this code belong to?
    // Unknown/released codes miss (ok:false) — the caller's policy is to
    // fall through to the default tenant, never to an error page. A
    // pre-migration row (game null) answers monopoly — the migration's
    // read-side back-compat.
    if (url.pathname === '/lookup' && req.method === 'GET') {
      const code = url.searchParams.get('code')?.toUpperCase() ?? ''
      const row = [
        ...this.ctx.storage.sql.exec<{ game: string | null }>('SELECT game FROM codes WHERE code = ?', code),
      ][0]
      if (row == null) return Response.json({ ok: false }, { status: 404 })
      return Response.json({ ok: true, game: row.game ?? DEFAULT_GAME })
    }
    return new Response('Not found', { status: 404 })
  }
}
