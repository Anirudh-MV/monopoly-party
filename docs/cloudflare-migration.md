# Cloudflare migration spec — Monopoly Party

Status: **council-reviewed; Phases 1 + 2 shipped.** Base commit `d752596`; Phase 1
landed as `c4d3abb` (ports refactor) + `e800cf9` (fuse checks) + the 5-char
ruling; Phase 2 landed as `d9c0ee9` (socket.io replaced by the JSON envelope
over plain WebSockets, verified against the spec's §4.3 bar). Target:
replace the DigitalOcean droplet with a single Cloudflare Worker on the
**Free plan** ($0 guaranteed — free limits fail closed, never bill),
serving the public without a party key at `party.anirudhmv.in`, WS
gateway at `party-ws.anirudhmv.in`.

This revision folds in the four council reviews (Game Designer, UX, UI,
Game Director). Rulings are marked **[ruled]**; open items are marked
**[Phase 3]** or **[probe]**.

## 1. Verdict and budget

Feasible. Verified against CF docs (Dec 2026), the live account, and a local
benchmark of the real engine. The binding quota is **SQLite rows written
(100k/day)**; everything else has wide margin.

| Resource (daily, resets 00:00 UTC) | Free limit | This app's burn |
|---|---|---|
| SQLite rows written | 100,000 | **~2–3k per full 8-player game → ~35–60 games/day** with §5.3's discipline |
| DO requests | 100,000 | 20 inbound WS messages = 1 request; alarms count; pings via auto-response don't wake the DO. Non-binding. |
| DO duration | 13,000 GB-s | Hibernation evicts an idle DO after ~10 s **even mid-game with sockets attached**; alarms don't pin it in memory. Effectively non-binding. |
| Rows read | 5,000,000 | 41 reads per hibernation wake (§5.2). Non-binding. |
| Worker requests | 100,000 | WS upgrade = 1/connection + /version polls. Non-binding. |
| Static asset requests | **free, unlimited** | 18 files / 10.4 MB, limits are 20k files / 25 MiB each. |
| Storage | 5 GB total | ~66 KB/room (measured max, 8p, 35 rounds); expiry `deleteAll()` reclaims. |

**CPU per invocation: the Free plan's "10 ms" is a soft throttle, not a
burst kill line — measured (Phase 0, Dec 2026).** A wrangler-deployed
probe (plain Worker + SQLite DO burning a parameterized imul loop)
showed: the DO sustained **500M iterations ≈ 687 ms of continuous CPU,
3/3 attempts, zero error-1102 kills at any rung**; the plain Worker
failed only at ~500–750 ms (503 error page) — i.e. the DO is at least as
permissive as the Worker, and both tolerate two orders of magnitude
more than the docs' 10 ms for single bursts. Sustained abuse presumably
still gets throttled/terminated eventually. Against our measured engine
cost — avg 1.17 ms, p95 1.94 ms, **p99 3.26 ms** per action (applyAction
+ 9 views + all stringify + snapshot, 6,992 actions) — the headroom is
~200× at p99. The Phase 0 gate (budget ≥ 2× p99 = 6.5 ms) **PASSED with
~105× margin**. Caveat kept: single-burst tolerance is not a sustained
budget; nothing in this app runs hot (≈1.4k invocations/game, each
≤5 ms p99). The binding free-tier constraint remains rows written (§1).

When a quota exhausts, that operation errors until 00:00 UTC — no charge
ever. §6 defines the user-facing degradation.

## 2. Architecture

```
 TV / phones ── HTTPS ──► party.anirudhmv.in        (pages, /api/rooms, /version)
              ── WSS ───► party-ws.anirudhmv.in/ws/CODE  (gateway → RoomDO)
                      │
        ┌─────────────┴───────────────────────────┐
        │ Worker "monopoly-party"                  │
        │  assets: public/  (hashed bundles,       │
        │           _headers: HTML+CSS no-store)   │
        │  routes: /api/rooms (Turnstile),          │
        │          /ws/[code] → DO forwarding,      │
        │          /version                        │
        │  class RoomDO — one instance per room    │
        │    code (SQLite storage, Hibernation API)│
        └───────────────────────────────────────────┘
```

- **[ruled — Director]** **Single Worker** (assets + gateway + DO in one
  deploy): the split only shields rooms from *non-DO* deploys while
  reintroducing version-skew machinery; rejoin-via-token is a designed and
  tested flow. Consequences accepted: every deploy restarts live rooms
  (sockets drop, clients auto-rejoin). The deploy-mid-game gate is hard and
  **must cover the TV host socket, not just phones**. Deploy etiquette: check
  the god console for live rooms before deploying. **[probe]** measure on
  staging whether an assets-only deploy actually restarts *hibernated* DOs
  (versioned deploys may pin them until eviction — the cost may be smaller
  than spec'd); record the result here.
- `party-ws.anirudhmv.in` serves only the WS gateway; the gateway validates
  `Origin` against an allowlist (page host + ws host + workers.dev). No
  cookies involved; cross-origin WS is friction-free.
- The Node build stays — **[ruled — Director]** the six suites are the
  acceptance backbone and exercise the engine through the Node adapter;
  dual-runtime is the ports seam working as designed. **[ruled]** Anti-drift
  gate: `scenarios` + `remedy` re-run under vitest-pool-workers at Phase 3
  exit and again before cutover; every adapter bug fix gets a pinned
  regression scenario.

## 3. Mapping current code → Cloudflare

| Today | On Cloudflare |
|---|---|
| `src/shared/*` | **Unchanged** (pure, no Node imports) |
| `src/server/ports.ts` + the runtime modules (clock/lobby/god) | **Shipped in Phase 1** — per-room explicit `RoomHost { hub, registry, tokens, store, clock }`; the DO implements the same four ports |
| `sockets.ts` (Node adapter) | `RoomDO` `webSocketMessage`/`webSocketClose`; rate bucket moves into the WS attachment (16,384-byte cap — ours is ~100 B); idle sweep becomes the expiry alarm (`sweepIdleRooms` semantics pinned by `clockcheck`) |
| `clock.ts`'s two `setTimeout` fuses | One DO alarm multiplexed over min(deadline, grace, expiry). **[ruled — Game Designer F1]** wake-for-grace must NOT re-arm the deadline (the grace fire leaves `timerKey` untouched; only the deadline's own fuse nulls its key; the stale-key guard is reproduced against persisted keys). The asymmetries are pinned by `npm run clockcheck` (32 checks) — the DO's `runDue` must pass the same shapes. **[ruled — F3]** exact ties fire deadline-first; the grace pass then no-ops against what the hammer committed. |
| `persist.ts` snapshot format | Shared `v:1` wire/export format unchanged; the DO **storage row** differs (§5.2). **[ruled — Game Designer F2]** the DO room row must carry `timerKey`, `graceKey`, per-seat `socketId`/`disconnectedAt` (or re-arm from the absolute `s.deadline` on the state) — today's format drops them (`clockcheck` pins the drop); without them every ~10 s hibernation wake re-arms a fresh full-duration clock, so the decision clock could never run out, and the auction grace fuse would disarm under any quiet period. The validator's deliberate `deadline: null` on *imports* stays — imports are not hibernation wakes. |
| `node:crypto` randomUUID | `crypto.randomUUID()` (built in; already switched). `timingSafeEqual` is Node-gate-only; **`crypto.subtle.timingSafeEqual` does not exist** (draft error) — the CF deployment has no key to compare; Node keeps `node:crypto`. |
| socket.io server + client | JSON envelope + `Link` shim (§4.3) |
| Room codes | **[ruled — Director]** **5 chars, shipped** (`src/shared/codes.ts`: `CODE_LEN=5`, minted; `CODE_MIN=4` legacy tolerance so boot-restored rooms survive — the "restart never ends the party" guarantee outranks the transitional guessability). All surfaces source the constant; the sweep is complete (server, client, scripts). |

`qrcode` is client-side only (host/main.ts, esbuild-bundled) — no issue.

## 4. Runtime and transport

### 4.1 Ports (shipped)

`Hub` (send + connection lookup), `Registry` (room lookup), `Tokens`
(rejoin index over seats), `Store` (persistence), `Clock` (the two fuses).
The runtime owns the dedup keys and fire bodies; adapters own the mechanism.
The Node adapter lives in `sockets.ts` + `node-store.ts`; the DO adapter
implements the same four ports. Handler surface unchanged: same event names,
payloads, acks.

### 4.3 Transport envelope (Phase 2 — on Node first)

```
client → {t:"req", id:7, ev:"game:action", data:{…}}
server → {t:"ack", id:7, res:{ok:true}}
server → {t:"ev",  ev:"view", data:{…}}     // lobby, view, kicked, room:moved, room:closed
```

`Link` shim (src/client/link.ts) keeps `socket.on/emit/connected` so `net.ts`
and the TV keep their call shapes. **[ruled — UX F8]** reconnect backoff is
**unbounded** (socket.io parity: retry forever, delay cap ~5 s) — a bounded
shim turns every screen-lock/overnight-TV/flaky-Wi-Fi case into a dead
screen. **[ruled — UX F8]** `visibilitychange` → visible means "if not
connected, reconnect NOW" (the iOS unlock kick), not merely a ping on a live
socket. **[ruled — UX F10]** close code 4426 (protocol mismatch) drives a
**forced `/version` check directly** and suppresses the reconnect banner —
the pill must land even though `'connect'` never fires again. A Node `ws`
adapter speaks the same envelope so smoke/malformed run unchanged.

## 5. RoomDO storage and write budget

1. **Layout**: one `room` row (serialized room minus `state.log`, plus the
   **[ruled — F2]** live-timer fields: `timerKey`, `graceKey`, per-seat
   `socketId`/`disconnectedAt`), a `log` table (append per commit, trimmed to
   MAX_GAME_LOG **[ruled — Game Designer F6]** with the trim atomic in the
   same flush as the append — an export taken mid-buffer must survive its own
   re-import), plus deadline fields. Snapshot *export* format stays `v:1`
   with the log inline. **[deviation, shipped]** the implementation stores
   ONE row per commit (state + log + live fields together): SQLite-backed DO
   billing counts rows, not bytes, so the log-split gains nothing — recorded
   per workflow step 6; do not "fix" toward the split layout above.
2. **Wake reads**: the constructor runs on every hibernation wake (~10 s
   idle, even mid-game). It loads the `room` row + the last 40 log rows —
   exactly what `hostView` slices (views.ts). Full log is read only for god
   export. **The constructor must stay ≤ ~2 ms CPU** (Phase 3 test gate).
   **[ruled — F2]** the restored fuse keys/`s.deadline` make the wake resume
   the in-flight clock instead of re-arming a fresh duration.
   **[verified + fixed]** the restore path originally ran the wake through
   the IMPORT semantics (which null the fuse keys and the live deadline)
   - the acceptance review caught it and the fix re-applies the v:2 live
   fields AFTER the import-shaped restore; pinned by the eviction test
   (docheck: "an eviction wake resumes the in-flight decision clock").
3. **Write discipline**: 1 state row per commit; log rows buffered in memory
   and flushed every 25 entries, when the alarm re-arms (pre-hibernate), and
   on room close; **alarm armed only when min(deadline, grace, expiry)
   actually changes** (`setAlarm()` writes a row). **[ruled — Game Designer
   F4/F5]** log loss is cosmetic (no rule reads `s.log`; the money audit is
   the ledger, which rides the state row) and happens **routinely around any
   quiet period**, not just crashes — a few trailing lines may drop,
   including human-readable ruling records (forfeit headline, autoSettle
   headline, god notes); the state transfers themselves always survive.
4. **Keepalive**: `setWebSocketAutoResponse('ping' → 'pong')` — 30 s client
   ping answered at the edge without waking the DO (browser JS cannot send
   protocol pings).
5. **Expiry**: alarm at min(lastActive + ROOM_TTL_MS, empty-room 10-min TTL).
   **[ruled — Game Designer F7]** a DO wake caused by an *attached socket*
   refreshes `lastActive`; *alarm* wakes must not (auto-plays never extend
   the TTL — the existing rule); TV-attached rooms never expire (pinned by
   `clockcheck`; the CF wrinkle is that edge-answered pings produce zero
   `lastActive` refresh — hence the wake-time refresh). **[ruled — F8]** the
   empty-room predicate is exactly today's (no TV AND no seats AND no game);
   a lone waiting seat keeps the full 3 h (pinned by `clockcheck`). Known
   asymmetry vs Node: the TTL alarm runs on wall-clock even while hibernated,
   where a droplet outage never aged a room out — accepted. **[verified]**
    the DO's skip is *any-socket-attached* (a lone phone pins the room too) —
    strictly more permissive than the TV-only wording; accepted.
6. **resetRoom is a cross-DO handoff** **[ruled — Game Designer F10]**: the
   new code names a *different* DO. Order: create/address the new DO before
   any ack or payload references it; migrate TVs, dissolve phone tokens,
   sweep watchers (after TVs left the channel) — all emits BEFORE the old
   DO's `deleteAll()`; the close-flush must not race the deleteAll. A
   mid-handoff failure must not strand the party. Phase 3 vitest must pin
   the full flow (2 TVs + watcher + phones incl. one offline; old DO storage
   empty afterwards).
7. **Code uniqueness has no home inside a DO** **[ruled — Game Designer
   F11]**: a DO named by its code doesn't fail on collision — it lands the
   second party's clients in the first party's live room. The gateway owns
   uniqueness (create + reset both route through it): mint at the gateway,
   `POST /init` the DO, retry on 409. **[ruled]** the reset path passes the
   same Turnstile gate as creation, and the mint cap is enforced
   gateway-side (per-connection caps are re-farmable on reconnect).

## 6. Public access and abuse budget

- **No PARTY_KEY on the CF deployment.** The Node build keeps the gate for
  LAN parties — env-gated as today, zero new code.
- **Room creation** (`POST /api/rooms`, replacing the `room:create` socket
  event): Turnstile token checked server-side (siteverify subrequest; free,
  unlimited). **[ruled — Director]** the account's **one free WAF rate-limit
  rule goes on the WS route** (`/ws/*`), not on creation — creation is
  already Turnstile-gated, while blind bad-code guessing both probes the
  code space and burns DO instantiations. The unknown-code DO path must be
  minimal: one storage read, immediate close with a distinct close code, no
  writes — pinned by Phase 3 vitest.
- **Room codes are 5-char** (shipped, §3); guessing is further throttled by
  the per-socket rate bucket (in the WS attachment).
- **Quota exhaustion (rows-written)** **[ruled — Game Designer F9]**: the
  limited room **keeps firing auto-plays and the watchdog against in-memory
  state and keeps broadcasting views** — persistence is already best-effort
  at that moment; only storage writes stop. Freezing the clock would convert
  bounded waits into indefinite hostage stalls (the exact failure the
  decision clock exists to prevent — a DEBT freeze hangs the whole game on
  one absent debtor, invisible to the watchdog). The grace fuse and hammer
  stay live. Known leak to watch: re-arming the alarm writes a row, so a
  limited room may lose its *expiry* alarm and leak storage until 00:00 UTC
  — acceptable, note in ops.
- **Quota UX** **[ruled — UX F5/F6/F7, UI]**: phones get a **persistent
  dismissable banner over the live game view** (`.confirm-overlay.limited`,
  z 44 — under the update pill's z 45; body-level mount; no backdrop-dismiss)
  — the wallet chip and table stay visible, because hiding money for hours is
  the biggest panic trigger. TV gets an undismissable center cover
  (`.limited-overlay`, body-level z 7 — under the pill's z 8;
  `.cardprompt` visual language, `--money-bright` info tone — not error red).
  Copy prints the **local** resume time (next 00:00 UTC), and the three
  reassurances — money safe, seat kept, nothing to do:
  > Phone: "The party's free hosting hit its daily cap — the table is
  > resting, not gone. Your cash, deeds and seat are all safe. It picks up
  > right where it left off at 7:04 PM. Nothing to do for now."
  > TV: "Free hosting cap reached — the game is paused, everything is saved.
  > It resumes at 7:04 PM."
  While limited, the room skips TTL sweeps as long as any socket is
  attached; if the room does close first, the banner's hedge applies:
  "…if the room has closed by then, your host starts a fresh one and shares
  the new code."
- **Turnstile flow** **[ruled — UX F1/F3/F4, UI]**: the TV's connect-time
  auto-mint cannot survive (a challenge needs a gesture). The landing
  becomes a deliberate start screen: a "Start a party" button; after the
  tap, the widget renders **inline in the landing card, directly beneath the
  button** — flexible appearance in a `.roomcard`-styled frame (min ~14 vh,
  min-width 34vw), theme wired to the live theme toggle (never `auto`),
  never in `.cornerctl`. Copy: lead-in "One quick human check — keeps party
  crashers out. Your room appears right after."; failure copy "That check
  didn't pass — no room was created. Give it another go." (the ack handler
  must surface it — today it swallows silently). Wake-to-expired-room path
  shows "Your last room closed while this screen was away — start a fresh
  one below." The room card gains: "Anyone with this code can join — share
  it with your table."
- **Reconnect UX** **[ruled — UX F9/F11]**: while `view && !connected`, a
  slim persistent banner ("Connection blipped — finding your seat again…")
  and the deadline chip grays with a reason (the repo's freeze ruling);
  the tap-toast stays as the never-swallow-a-tap guard. After reconnecting,
  a one-time toast when the game advanced during the outage: "Back online —
  the game kept moving while you were away." No second "you're back"
  affordance for the common case — the update pill is the moment, its copy
  already pre-answers the money fear, and it stays byte-identical.
- **Asset freshness** **[ruled — UI]**: content-hash the **CSS too, not just
  the JS bundles** (the CSS files sit outside esbuild and would otherwise be
  the one stale-cache layer across a pill reload); `_headers` no-store on
  `*.html`; hashed assets immutable; the build rewrites the HTML script/link
  tags; `location.reload()` stays cache-bust-free (ratified). NICE: a boot
  placeholder in `#app` for the TV's blank module-load frame.

## 7. Shipped with Phase 1

- **M2 timer leak** — fixed (`1976ae3`), sweep clears both fuses; pinned by
  `clockcheck`.
- The `Hub`/`Registry`/`Tokens`/`Store`/`Clock` ports; the runtime is
  per-room explicit (no module globals); the fuse asymmetries are pinned by
  the new `npm run clockcheck` suite (32 checks).
- 5-char room codes with legacy-4 tolerance (`src/shared/codes.ts`).

## 8. Phase 0 — CPU/limits probe (COMPLETE — gate passed)

The CF **MCP cannot deploy DO workers** (its `migrations`/`exports` schemas
fail validation — verified live), so the spike and all production deploys go
through **wrangler**. `scripts/cf-cpu-probe/` holds the probe (plain Worker +
SQLite DO burning a parameterized iteration count) — kept for re-runs.

**Run results (Dec 11 2026, account `1edbe6d6…`, workers.dev subdomain
`anirudhmv21`):** RTT floor 115 ms; DO rung ladder 10M→500M iterations,
3/3 ok at every rung, **zero error-1102 kills anywhere**; largest DO rung
500M @ 802 ms wall ≈ **687 ms sustained CPU** (slope ~1.4 ms/1M iters);
plain Worker failed at 400M (~530–740 ms, Cloudflare 503 error page) —
the DO is at least as permissive as the Worker. **Gate (≥ 6.5 ms): passed
with ~105× margin.** Interpretation and caveat recorded in §1. The probe
worker was deleted after the run (the scaffold stays for re-measurement).
Procedure for re-runs: `npx wrangler deploy -c scripts/cf-cpu-probe/wrangler.jsonc`
→ wait ~30 s for edge propagation (fresh deploys 404/503 briefly — the
first ladder attempt hit exactly that) → `node scripts/cf-cpu-probe/run-probe.mjs`
→ `npx wrangler delete --name monopoly-cpu-probe --force`.
Deploys mint build IDs the same way as today (`scripts/build-clients.mjs`
bakes them; the Worker's `/version` serves `env.BUILD`); **[ruled —
Director]** the deploy procedure (wrangler, build-ID parity,
check-live-rooms-first) replaces the droplet section in AGENTS.md at
cutover.

## 9. Phases, acceptance, and the cutover bar

| Phase | Scope | Exit check | Status |
|---|---|---|---|
| 0 | CPU probe via wrangler | measured DO CPU budget ≥ 6.5 ms, written into §1 | **passed** — DO sustained ~687 ms with zero kills (~105× the 6.5 ms bar; results in §1, probe deleted) |
| 1 | RoomRuntime ports on Node + M2 + 5-char codes | all suites green; no behavior change | **shipped** (`c4d3abb`, `e800cf9`, §7) |
| 2 | Envelope + Link + Node `ws` adapter | smoke/malformed green over the new transport; unbounded backoff + 4426→pill pinned | **shipped** (`d9c0ee9`, + verification fold-ins; 21-check `linkcheck` suite) |
| 3 | RoomDO + Worker (domains, Turnstile, WAF rule on `/ws/*`, quota UX per §6) | vitest-pool-workers: join/rejoin/alarm-expiry/import-export; **deploy-mid-game rejoin incl. the TV socket**; constructor CPU ≤ 2 ms; unknown-code path minimal (one read, no writes, distinct close); reset flow per §5.6; concurrent-mint test per §5.7; quota state per §6 (limited room still auto-plays + broadcasts); `scenarios`+`remedy` re-run under the workers pool | **parts 1-4 shipped** (`f52c61b` DO+gateway, `6033dab` room-bound clients, `6be44bc` docheck suite incl. the parity runs; staging green at `monopoly-party.anirudhmv21.workers.dev`; constructor budget + deploy-mid-game fold into the Phase 4 soak) |
| 4 | Staging soak: 8-phone game, iOS lock/unlock, redeploy mid-game, audio on iOS (no Range support on assets) | full 35-round bot game + redeploy mid-game on staging; countdown *resumes* after rejoin (the F1/F2 user-visible signature) | **automated half passed**: the 8-seat soak green — mid-game deploy (organic effect recorded) + the all-seats sever: every phone AND the TV rejoined in 4s, state intact, game kept moving; docheck's real-eviction pin covers the server side. The human half (real iOS devices, screen locks, audio) folds into the cutover session below |
| 5 | Cutover | the Director’s ten-point bar below | **hostnames + abuse budget live**: `party.anirudhmv.in` (pages) + `party-ws.anirudhmv.in` (the WS host the clients actually dial, `/api/config`-advertised, Origin-allowlisted) serving, full smoke green on production THROUGH the dedicated WS host; the free-plan WAF rate-limit rule is ON the WS route (block >30 handshakes/10s/IP). Remaining: the human bar session (real phones + iOS), the Turnstile keys (`wrangler secret put TURNSTILE_SECRET` + the `TURNSTILE_SITE` var once the widget exists in the dashboard — creation is ungated until then), and the droplet decommission — in that order |

**Cutover bar (all on the live hostnames, one session, real phones + a real
iOS device, no party key; the droplet is destroyed the same day it passes;
archive `/var/lib/monopoly-party` as a tarball first):**

1. Cold public game end-to-end: ≥4 players (one iOS), Turnstile from a cold
   client, joins via QR and typed code, played to a bankruptcy victory.
2. Alarm fires while the DO hibernated: a player airplane-modes during their
   decision; the deadline fires, the auto-action commits and broadcasts; the
   phone returns and rejoins with correct state; iOS lock/unlock re-ping.
3. Auction grace pass live: a second disconnected player mid-auction — the
   fuse passes them and the hammer falls while they're gone.
4. Hibernation wake mid-game: everyone idles ≥60 s mid-decision then acts;
   ping/pong keeps a TV's socket alive across a ≥10 min idle.
5. `wrangler deploy` mid-game on the live hostnames: every socket (phones
   **and TV**) drops and auto-rejoins; state identical; game continues.
6. Persistence: state survives (5); god export mid-game → import into a
   fresh live room → resume.
7. The estate rule once live: a mid-game voluntary exit with a player-debt
   routes through `forfeitSeat`.
8. Abuse surface: disallowed-Origin WSS refused; 20 blind bad-code guesses
   throttled/closed cheaply; stale pre-deploy tab shows the update pill.
9. Budget telemetry: SQLite rows-written delta for the verification game
   ≤ ~4k; otherwise audit §5.3 before decommission.
10. DNS on both hostnames verified on CF only.

## 10. The multi-game platform (the next architecture round)

**[user-directed]** The worker becomes a PARTY PLATFORM: many games behind
one gateway, one codes registry, one WS host — monopoly is the first
tenant, moved off the root path so the root becomes the game browser.

### 10.1 The shape

```
 party.anirudhmv.in/            → the game browser (a landing of game
                                   cards + a "have a code?" input)
 party.anirudhmv.in/monopoly    → the monopoly TV (host.html today)
 party.anirudhmv.in/monopoly/join → the monopoly controller (the phone)
 party.anirudhmv.in/join?code=X  → THE AGNOSTIC JOIN: server-side lookup
                                   of the code's game, a 302 to
                                   /<game>/join?code=X. No page, no flash.
 party-ws.anirudhmv.in/ws/CODE   → the gateway resolves the code's game
                                   via CodesDO, then routes to that
                                   game's DO class.
```

- **One worker, per-game DO classes.** The shared platform is the
  gateway + CodesDO + the client transport (BoundSocket/Link/boot
  config) + the envelope; each game is its own DO class + engine
  registered in the same wrangler config. A second game adds a class,
  a binding, and a browser card — no platform surgery.
- **The codes registry is the platform's spine.** CodesDO mints with a
  `game` field (default `monopoly` — back-compat), answers
  `GET /lookup?code=` → the game (or 404), and releases on expiry as
  today. The code space stays shared and game-blind (7.9M codes serve
  every tenant; collisions across games are handled by the same INSERT
  OR IGNORE).
- **Joins stay agnostic everywhere.** The TV's QR already points at
  `/join?code=X` — it keeps working untouched: the 302 lands on the
  right game's controller with the code prefilled. The phone's stored
  session (token + code) dials `/ws/CODE`; the gateway resolves the
  game, so rejoin works from any tenant.
- **The WS handshake gains one lookup.** The gateway asks CodesDO for
  the code's game before forwarding the upgrade (+1 DO request per
  handshake — negligible against the connect-once-per-room pattern).
  Unknown codes close 4404 as today, now at the gateway.

### 10.2 The browser page

`public/browser.html` — the landing visual language (the existing
`.landing` styles), one card per game. Monopoly's card: logo, name,
"2-8 players, phones are controllers", → /monopoly. Below the cards,
the "have a code?" input → `/join?code=X` (the same agnostic path the
QRs use). The games list is hardcoded for one tenant; the extension
point (serving the list from /api/config) is deliberately deferred
until a second game exists.

### 10.3 The seam contracts (ruled by the council, gated on game #2)

The minimal-honest subset ships NOW (the Director): the path move,
the browser page, the CodesDO game field + /lookup, the /join 302, and
the /?room= rescue redirect — on BOTH hosts. These contracts are the
platform’s honesty rules a second game MUST ship with (each was a
ship-blocker finding in its own right):

1. **The attach acks carry the game; every client asserts its own.**
   The join/mirror forms dial /ws/CODE directly — without the assert,
   a game-B code typed into game A’s form joins the wrong room and
   renders a foreign schema. On mismatch: never an error page — redirect
   through the agnostic /join?code=X. (The wrong-room failure the F11
   ruling exists to prevent, one level up.)
2. **Per-game session keys.** Monopoly keeps mp-token/mp-playerid/
   mp-code (origin-global, back-compat); game #2 MUST namespace its
   own (mp-<game>-token) — a second controller reading monopoly’s keys
   auto-dials the wrong room.
3. **The URL’s ?code= beats the stored session** (shipped now): a
   phone with an old session scanning a NEW room’s QR joins the table
   it scanned — the old behavior silently rejoined the old room.
4. **The WS handshake gains the lookup** (game #2): the gateway asks
   CodesDO for the code’s game, then routes to that game’s DO class.
   The DO’s own 4404 stays as the race guard (expire/reset wipe the
   DO before releasing the code — the lookup passes in that window);
   a lookup-miss still falls through to the default tenant; a lookup
   ERROR refuses the handshake (fail closed — never answer "No room" for
   a live game-B room). One tenant makes the dispatch a constant, so it
   ships deferred (the Director’s scope ruling), not dead code on the
   hot path.
5. **The registry backstop** (game #2’s MUST): the release convention
   lives in each game’s expire/reset — N authors, N chances to forget.
   CodesDO gains an alarm sweep: aged candidates get PROBED (the game
   field says which binding to ask "is this code live?") and only dead
   ones release — a naive age-sweep would kill TV-attached rooms that
   legitimately outlive any TTL. (Shipped NOW instead: the alarm-write
   retry flag — the quota-death leak the sweep was demanded over.)
6. **The shared write budget is account-global.** A second game’s
   chattier engine taxes monopoly’s daily capacity — the Director must
   own that number per tenant at onboarding, not discover it at
   launch.
7. **The copy rule:** the browser page, /join, and the WS never name
   a game; game #2 ships its own controller bundle and its own card.

### 10.4 Back-compat notes

- The TV bookmark `/?room=CODE` breaks (the root is now the browser);
  the TV's stored host tokens (`mp-host-CODE`) are path-agnostic and
  keep working — a re-bookmark at /monopoly?room=CODE is the only
  migration cost, noted on the browser page if it detects ?room=.
- Node parity: the express host mirrors the same path map + the /join
  302, so both hosts stay identical until decommission.
- The sim page moves under the tenant: /monopoly/simulate.
