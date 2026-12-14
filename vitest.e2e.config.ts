import { defineConfig } from 'vitest/config';

// Browser tests of the site. Each starts its own local chain (anvil from
// Foundry), a server and the site, and drives Google Chrome.
export default defineConfig({
  test: {
    include: ['packages/web/e2e/**/*.test.ts'],
    testTimeout: 15 * 60_000,
    hookTimeout: 15 * 60_000,
    fileParallelism: false,
  },
});
