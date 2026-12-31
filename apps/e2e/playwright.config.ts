import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3107;
const baseURL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${DEFAULT_PORT}`;
// The local server's Postgres: 127.0.0.1, port E2E_DB_PORT (default 5432), database E2E_DB (default jotbury_e2e).
const DB_ADDR = `127.0.0.1:${process.env.E2E_DB_PORT ?? '5432'}`;

// These tests make the server slow on purpose, with a page that is large and has a long history. Several at once would make it
// slow for each other. When tests run side by side, one of these runs at a time, next to the others.
const SLOW_ON_PURPOSE = ['**/together.spec.ts', '**/live-rest.spec.ts'];

export default defineConfig({
  testDir: './tests',
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: SLOW_ON_PURPOSE,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'chromium-slow',
      testMatch: SLOW_ON_PURPOSE,
      workers: 1,
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  ...(process.env.E2E_BASE_URL
    ? {}
    : {
        webServer: {
          command: 'node src/server.ts',
          cwd: path.resolve(__dirname, '../api'),
          url: baseURL,
          reuseExistingServer: false,
          timeout: 30_000,
          env: {
            PORT: String(DEFAULT_PORT),
            HOST: '127.0.0.1',
            NODE_ENV: 'test',
            AUTH_ALLOW_REGISTRATION: 'true',
            JWT_SECRET: 'e2e-local-only',
            // The made-up Notion of notion-import.spec.ts.
            NOTION_API_URL: process.env.E2E_NOTION_URL ?? 'http://127.0.0.1:3197',
            APP_DATABASE_URL: `postgresql://notion_test_user@${DB_ADDR}/${process.env.E2E_DB ?? 'jotbury_e2e'}`,
            AUTH_DATABASE_URL: `postgresql://notion_auth_user@${DB_ADDR}/${process.env.E2E_DB ?? 'jotbury_e2e'}`,
            WEB_DIST: path.resolve(__dirname, '../web/dist'),
            // E2E_GUESTS=1 runs the local server with the guests feature on. The tests learn the mode from the server
            // (helpers.ts serverHasGuests; E2E_GUESTS is also checked against it), so the suite runs in full either way.
            ...(process.env.E2E_GUESTS === '1' ? { JOTBURY_GUESTS: '1' } : {}),
          },
        },
      }),
});
