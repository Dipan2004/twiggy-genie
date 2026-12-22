import { defineConfig } from 'vitest/config';

// Zero tests is allowed during T00; later tasks add them.
export default defineConfig({
  test: {
    include: ['{packages,apps,tests}/**/*.test.ts'],
    passWithNoTests: true,
  },
});
