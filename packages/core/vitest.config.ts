import { defineConfig } from 'vitest/config';

/** Unit and contract tests: no network, no Docker. Integration tests: vitest.integration.config.ts */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx', 'src/**/*.test.ts'],
    exclude: ['test/integration/**', '**/node_modules/**'],
    environment: 'node',
    // Windows can fail to terminate dozens of workers when several worktrees run the suite at
    // once; forked workers die observably, and four is enough for this suite (#128).
    pool: 'forks',
    minWorkers: 1,
    maxWorkers: 4,
  },
});
