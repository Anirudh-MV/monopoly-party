// Worker bindings + vars (src/worker/wrangler.jsonc is the source of
// truth for the names; this file is the source of truth for the types).

export interface Env {
  /** One RoomDO per room code. */
  ROOMS: DurableObjectNamespace
  /** The single code-uniqueness registry (mint/release). */
  CODES: DurableObjectNamespace
  /** The static site (public/). */
  ASSETS: Fetcher
  /** Build id baked into this deployment (the update pill's comparison). */
  BUILD: string
  /** The public pages host — join URLs and the WS Origin allowlist. */
  PAGE_HOST: string
  /** The Turnstile secret key (unset on staging: creation is ungated). */
  TURNSTILE_SECRET: string
  /** The Turnstile sitekey (public; empty on staging). */
  TURNSTILE_SITE: string
  /** The dedicated WS hostname (the clients dial it; empty = same-origin). */
  WS_HOST: string
  /** Protocol generation window; outside it the WS closes 4426 (pill). */
  PROTOCOL_MIN: string
  PROTOCOL_MAX: string
}
