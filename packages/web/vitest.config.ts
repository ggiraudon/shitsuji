import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/** Component tests run in jsdom with Testing Library; no network. */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    clearMocks: true,
  },
});
