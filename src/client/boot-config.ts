// ── Boot config: one fetch before the first dial ──
// /api/config tells the client where to dial WS (the dedicated host on
// the production CF deployment; same-origin anywhere else) and whether
// room creation carries a human check. Both clients await this before
// their first connection — the join button and the stored-session
// rejoin ride the same promise.

import { setWsHost } from './bound-socket.js'

export const bootReady: Promise<void> = fetch('/api/config', { cache: 'no-store' })
  .then((r) => r.json())
  .then((cfg: { wsHost?: string | null }) => {
    setWsHost(cfg.wsHost ?? null)
  })
  .catch(() => {
    /* any failure: dial same-origin, as before */
  })
