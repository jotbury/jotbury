import { PrismaClient } from '@prisma/client';
import { resolveDbConfig } from './db-config.ts';
import {
  dropPendingInvalidations,
  flushPendingInvalidations,
  savingLiveEditsFirst,
} from './collab/invalidate.ts';
import { GUESTS_SETTING_SQL, guestCap, guestsEnabled } from './guests/config.ts';

// Two dedicated database roles (see prisma/rls.sql):
//   app_user  (APP_DATABASE_URL)  — workspace-scoped data, bound by RLS to the
//     caller's workspaces via SET LOCAL app.user_id.
//   app_auth  (AUTH_DATABASE_URL) — pre-workspace identity ops (register/login/
//     refresh). Can manage users/refresh_tokens and create initial workspace
//     scaffolding, but cannot read workspace content.
//   app_worker (WORKER_DATABASE_URL) — the webhook delivery worker ONLY. It can run the three worker functions
//     (claim, complete, prune deliveries) and nothing else; request handlers never hold these rights, so a bug in
//     request or login code cannot read other tenants' webhook URLs and signing secrets.
// In test mode the clients default to the local trust-auth dev database so the
// suite runs without env setup; CI / production always set the real URLs.
const config = resolveDbConfig(process.env);
const { appUrl, authUrl, workerUrl } = config;

/** True when a worker connection is configured. Without it webhook deliveries are simply not sent (they queue up). */
export const webhookWorkerConfigured = Boolean(workerUrl);

export const appUserPrisma = new PrismaClient({
  datasources: { db: { url: appUrl } },
  log: config.prismaLog,
});

// Flush queued in-memory collab room invalidations only after the interactive
// transaction commits; drop them on rollback so aborted writes never destroy rooms.
// A callback can run more than once: when the page it replaces has live edits that are not saved yet, replaceLiveDoc ends
// it, they are saved, and it runs again (savingLiveEditsFirst). So before that call it does nothing outside the database.
const origAppUserTransaction = appUserPrisma.$transaction.bind(appUserPrisma);
const runTransaction = async (arg: unknown, options?: unknown): Promise<unknown> => {
  if (typeof arg === 'function') {
    let txClient: object | null = null;
    let result: unknown;
    try {
      const fn = arg as (tx: unknown) => Promise<unknown>;
      result = await (origAppUserTransaction as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => Promise<unknown>)(
        async (tx: unknown) => {
          txClient = tx as object;
          // Guests: every app-role transaction (identity-bound, public share writes, the projector) sees the flag,
          // so the guest paths and guards in rls.sql block 27 are open only while JOTBURY_GUESTS=1 and inert otherwise.
          if (guestsEnabled()) {
            await (tx as { $executeRawUnsafe: (q: string, ...a: unknown[]) => Promise<unknown> }).$executeRawUnsafe(
              GUESTS_SETTING_SQL,
              String(guestCap()),
            );
          }
          return fn(tx);
        },
        options,
      );
    } catch (err) {
      if (txClient) {
        dropPendingInvalidations(txClient);
      }
      throw err;
    }
    if (txClient) {
      try {
        flushPendingInvalidations(txClient);
      } catch {
        /* post-commit invalidation must never turn a committed transaction into a thrown error */
      }
    }
    return result;
  }
  return (origAppUserTransaction as (queries: unknown, opts?: unknown) => Promise<unknown>)(arg, options);
};
appUserPrisma.$transaction = ((arg: unknown, options?: unknown) =>
  savingLiveEditsFirst(() => runTransaction(arg, options))) as typeof appUserPrisma.$transaction;

export const appAuthPrisma = new PrismaClient({
  datasources: { db: { url: authUrl } },
  log: config.prismaLog,
});

// The worker client falls back to a never-queried placeholder URL (see db-config.ts).
export const appWorkerPrisma = new PrismaClient({
  datasources: { db: { url: config.workerClientUrl } },
  log: config.prismaLog,
});

/**
 * Ends one connection pool. When Prisma's engine could not even read a client's last query (a JSON value nested too
 * deeply, say), that old error comes back from every $disconnect() and the pool stays open, until another query is made.
 */
export async function closePool(client: PrismaClient): Promise<void> {
  try {
    await client.$disconnect();
  } catch {
    await client.$queryRaw`SELECT 1`.catch(() => {}); // whether the database answers does not matter
    await client.$disconnect();
  }
}

/** Ends all three connection pools, for a process that is about to exit. One failing does not leave the others open. */
export async function closeDatabasePools(): Promise<void> {
  const results = await Promise.allSettled([appUserPrisma, appAuthPrisma, appWorkerPrisma].map(closePool));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}
