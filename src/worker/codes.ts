// ── CodesDO: the code-uniqueness registry ──
// Council finding F11: a DO is NAMED by its room code, so a collision
// doesn't fail the mint — it lands the second party's clients in the
// first party's live room. A cross-table view of live codes has no home
// inside a RoomDO, so the gateway owns uniqueness: every code is
// minted HERE (INSERT OR IGNORE — atomic, no TOCTOU) and released when
// its room expires or resets. Room creation (the /api/rooms route) and
// the in-DO reset handoff both come through this one registry.

import { DurableObject } from 'cloudflare:workers'
import { CODE_CHARS, CODE_LEN } from '../shared/codes.js'
import type { Env } from './env.js'

export class CodesDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    void ctx.blockConcurrencyWhile(async () => {
      await ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, at INTEGER)')
    })
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/mint' && req.method === 'POST') {
      // The room's timer/cap preferences ride the mint (the reset
      // handoff keeps them, matching the Node adapter's resetRoom).
      const body = (await req.json().catch(() => null)) as { turnTimeoutMs?: unknown; roundsCap?: unknown } | null
      const turnTimeoutMs =
        typeof body?.turnTimeoutMs === 'number' && Number.isInteger(body.turnTimeoutMs)
          ? Math.max(0, Math.min(3_600_000, body.turnTimeoutMs))
          : undefined
      const roundsCap =
        typeof body?.roundsCap === 'number' && Number.isInteger(body.roundsCap)
          ? Math.max(0, Math.min(999, body.roundsCap))
          : undefined
      // INSERT OR IGNORE + rowsWritten: the atomic claim. 24^5 ≈ 7.9M
      // codes — collisions are ~impossible at party scale; 5 tries is
      // belt-and-braces against a freak repeat.
      for (let i = 0; i < 5; i++) {
        let code = ''
        for (let j = 0; j < CODE_LEN; j++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]
        const res = this.ctx.storage.sql.exec('INSERT OR IGNORE INTO codes (code, at) VALUES (?, ?)', code, Date.now())
        if (res.rowsWritten > 0) return Response.json({ ok: true, code, turnTimeoutMs, roundsCap })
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
    return new Response('Not found', { status: 404 })
  }
}
