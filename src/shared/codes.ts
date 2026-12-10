// ── Room codes: one source of truth ──
// The code length is a named constant (council ruling): every surface —
// minting, validation, QR/TV display, client inputs, test assertions —
// imports it, never a hard-coded width. The Director ruled the public
// instance mints 5 characters (24^5 ≈ 7.9M space; a blind guess on the
// now-keyless public hostname costs a DO instantiation, so shrinking the
// live-code hit rate by 24x is the cheapest abuse mitigation available).
//
// CODE_MIN is the legacy tolerance: rooms minted before the ruling carry
// 4 characters, and the boot restore + rejoin paths must keep serving
// them — "a restart never ends the party" outranks the marginal
// guessability of a code space that empties itself within one 3h TTL.

export const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ' // no I/O — they confuse party guests
export const CODE_LEN = 5 // what the server mints
export const CODE_MIN = 4 // what validation still accepts (legacy rooms)

export const CODE_RE = new RegExp(`^[A-Z]{${CODE_MIN},${CODE_LEN}}$`)

// What the join input shows as a placeholder: the first CODE_LEN letters
// of the alphabet ("ABCDE") — self-updating if the length ever moves.
export const CODE_PLACEHOLDER = CODE_CHARS.slice(0, CODE_LEN)
