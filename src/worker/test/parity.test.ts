// ── The parity runs (the Director's MUST gate) ──
// The engine suites are whole-corpus scripts; importing them inside
// workerd proves the shared engine + runtime layer runs unchanged on
// the Durable Object's platform. On failure they throw (process.exit
// does not exist inside workerd — a loud, correct failure signal); on
// success they return cleanly after printing their tallies.
//
// Run: npm run docheck

/// <reference types="@cloudflare/vitest-pool-workers" />
import { expect, test } from 'vitest'

test(
  'the scenarios corpus (750 checks) passes inside workerd',
  async () => {
    await import('../../server/scenarios.js')
    expect(true).toBe(true)
  },
  120_000,
)

test(
  'the remedy corpus (49 checks) passes inside workerd',
  async () => {
    await import('../../server/remedy-check.js')
    expect(true).toBe(true)
  },
  120_000,
)
