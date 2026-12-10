import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/fixtures/**', 'node_modules/**'],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    allowOnly: false,
    setupFiles: ['test/setup/offline.ts', 'test/setup/fault-hooks.ts'],
  },
});
