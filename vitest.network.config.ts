import { defineConfig } from 'vitest/config';

// The programs as their users run them: the operator's commands, servers and
// the agent as processes of their own, each test on a local chain it starts.
export default defineConfig({
  test: {
    include: ['packages/*/network/**/*.test.ts'],
    environment: 'node',
    testTimeout: 3 * 60_000,
    hookTimeout: 3 * 60_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
