// The Durable Object test program: runs inside workerd via
// @cloudflare/vitest-plugin against the REAL wrangler.jsonc bindings —
// the same RoomDO/CodesDO the deployed worker runs.
// Run: npm run docheck
import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
    }),
  ],
  test: {
    include: ['src/worker/test/**/*.test.ts'],
    // the engine-suite parity runs are whole-corpus scripts — they need
    // a real budget, not the 5s default
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
