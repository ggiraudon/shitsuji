import { defineConfig } from 'vitest/config';

/** The daemon's unit tests spawn child processes; keep the pool small and forked on Windows (#128). */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    minWorkers: 1,
    maxWorkers: 2,
  },
});
