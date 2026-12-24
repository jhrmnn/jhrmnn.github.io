// Worker tests run inside the Workers runtime (workerd) with a local D1.
// Outbound fetches and the static assets are faked per test (worker/test/).
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      main: 'worker/index.ts',
      miniflare: {
        compatibilityDate: '2025-12-01',
        // Only for Vitest's own runner, which imports node:inspector; the
        // Worker itself doesn't need Node APIs.
        compatibilityFlags: ['nodejs_compat'],
        d1Databases: ['DB'],
        durableObjects: { SENDER: { className: 'Sender', useSQLite: true } },
        bindings: { TEST_MIGRATIONS: await readD1Migrations('worker/migrations') },
      },
    }),
  ],
  test: {
    include: ['worker/test/**/*.test.ts'],
    setupFiles: ['worker/test/setup.ts'],
  },
}));
