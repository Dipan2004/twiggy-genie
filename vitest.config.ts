import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Zero tests is allowed during T00; later tasks add them.
export default defineConfig({
  resolve: {
    // Tests run against workspace sources, so no build is needed first.
    alias: {
      '@twiggy/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@twiggy/db': fileURLToPath(new URL('./packages/db/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['{packages,apps}/**/*.test.{ts,tsx}'], // tests/ (T12, needs a target) runs through test:submission / test:extended
    passWithNoTests: true,
    maxWorkers: 4, // 12 parallel workers + several embedded Postgres servers intermittently crashed workers on Windows
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
