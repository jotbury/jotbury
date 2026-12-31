// Connection settings for the three database roles, resolved from the environment (see db.ts for the role split).
// Kept free of any Prisma import so every branch is unit-testable in-process.

export interface DbEnv {
  NODE_ENV?: string;
  APP_DATABASE_URL?: string;
  AUTH_DATABASE_URL?: string;
  WORKER_DATABASE_URL?: string;
  PRISMA_LOG?: string;
}

export interface DbConfig {
  appUrl: string | undefined;
  authUrl: string | undefined;
  /** Undefined when no worker URL is configured (outside test mode). */
  workerUrl: string | undefined;
  /** The URL the worker client is constructed with: the configured one, or a placeholder that is never queried. */
  workerClientUrl: string;
  prismaLog: ('warn' | 'error')[];
}

// A PrismaClient cannot be constructed without a URL, and a missing WORKER_DATABASE_URL must never stop the app from
// starting (the worker is simply not started, see app.ts). The placeholder points nowhere and is never queried.
export const WORKER_PLACEHOLDER_URL = 'postgresql://worker-not-configured@127.0.0.1:1/none';

const TEST_APP_URL = 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';
const TEST_AUTH_URL = 'postgresql://notion_auth_user@127.0.0.1:5432/notion_test';
const TEST_WORKER_URL = 'postgresql://notion_worker_user@127.0.0.1:5432/notion_test';

/** In test mode the clients default to the local trust-auth dev database; CI / production always set the real URLs. */
export function resolveDbConfig(env: DbEnv): DbConfig {
  const isTest = env.NODE_ENV === 'test';
  const appUrl = env.APP_DATABASE_URL ?? (isTest ? TEST_APP_URL : undefined);
  const authUrl = env.AUTH_DATABASE_URL ?? (isTest ? TEST_AUTH_URL : undefined);
  const workerUrl = env.WORKER_DATABASE_URL ?? (isTest ? TEST_WORKER_URL : undefined);
  return {
    appUrl,
    authUrl,
    workerUrl,
    workerClientUrl: workerUrl ?? WORKER_PLACEHOLDER_URL,
    prismaLog: env.PRISMA_LOG ? ['warn', 'error'] : [],
  };
}
