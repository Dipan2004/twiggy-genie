import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * T12: the black-box acceptance suites (P0-TESTS.md). They talk to BASE_URL over HTTP only; DATABASE_URL is used only by the
 * rows marked [DB]. With no BASE_URL a disposable local target is started (tests/helpers/globalSetup.ts).
 * Not part of `pnpm test:serial`: that run excludes tests/ (see the root vitest.config.ts).
 */
/** Captured here, before Vite rewrites process.env.BASE_URL to its own base path ('/'). */
const external = (k: string) => (process.env[k] ?? '').trim();
const BASE_URL = external('BASE_URL').startsWith('http') ? external('BASE_URL') : '';

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  resolve: {
    alias: {
      '@twiggy/core': fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url)),
      '@twiggy/db': fileURLToPath(new URL('../packages/db/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['tests/{submission,extended}/**/*.test.ts'],
    globalSetup: ['tests/helpers/globalSetup.ts'],
    setupFiles: ['tests/helpers/setup.ts'],
    fileParallelism: false, // one shared target; keeps Windows hosts stable
    maxWorkers: 1,
    testTimeout: 90_000,
    hookTimeout: 180_000,
    passWithNoTests: false,
    // a deployment under test; empty => globalSetup starts the local target and provides its values instead
    provide: {
      BASE_URL,
      BASE_URL_2: external('BASE_URL_2'),
      DATABASE_URL: external('DATABASE_URL'),
    },
  },
});
