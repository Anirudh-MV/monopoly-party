// ── Room manager barrel ──
// The split lives behind this file: the one module the suites and the
// server entry import ('./rooms.js') keeps its exact public surface —
// re-exported from the focused modules.
//   core.ts      — the Room type, identity minting, host migration
//   ports.ts     — the RoomHost seams (Hub/Registry/Tokens/Store/Clock)
//   clock.ts     — the one commit path, the broadcast surface, the decision
//                  clock + auto-plays, the estate rule (forfeitSeat)
//   persist.ts   — the shared snapshot format: validate/serialize/restore
//   node-store.ts— the Node fs store (coalesced writes, boot restore)
//   lobby.ts     — lobby lifecycle handler bodies (join/leave/reset/…)
//   god.ts       — the god console
//   sockets.ts   — the Node adapter: attach() builds the ports, wires the
//                  connection handler, rate limiting, event registration

export { commit, decisionFor, debtAutoActions, remedyActionsFor, auctionGraceActions, forfeitSeat } from './clock.js'
export { validateSnapshot, type RoomSnapshot } from './persist.js'
export { flushSnapshots } from './node-store.js'
export { sweepIdleRooms, attach, type WsGate } from './sockets.js'
export { DEFAULT_ROUNDS_CAP, type Room } from './core.js'
