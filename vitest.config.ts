import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const limiterSrc = fileURLToPath(new URL('./packages/limiter/src/index.ts', import.meta.url));

export default defineConfig({
  resolve: { alias: { '@quotaguard/limiter': limiterSrc } },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
          exclude: ['**/*.int.test.ts', '**/node_modules/**'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['packages/*/test/**/*.int.test.ts', 'apps/*/test/**/*.int.test.ts'],
          // Integration suites share one Postgres database and Redis DB.
          fileParallelism: false,
          testTimeout: 20_000,
        },
      },
    ],
  },
});
