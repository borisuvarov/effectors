import { defineConfig } from 'vitest/config';

// Tests on a throwaway chain: each file starts its own anvil (Foundry) and
// deploys a fresh market on it.
export default defineConfig({
  test: {
    include: ['contracts/test/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
