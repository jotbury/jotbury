import type { Prisma } from '@prisma/client';

/** The account's password changed or was reset after the request authenticated. Routes answer 401 `unauthorized`. */
export class CredentialsChangedError extends Error {
  constructor() {
    super('credentials changed');
  }
}

const KEY_PREFIX = 'jotbury:credentials:';

/**
 * Serialises everything that issues or relies on an account's credentials: sign-in, refresh, password change and
 * reset, API token creation and connection rotation. A transaction-scoped advisory lock keyed on the user id: it needs
 * no table privilege, works on the auth and the app connection alike, and is released at commit or rollback. Two users
 * whose keys collide only wait for each other.
 */
export async function lockCredentials(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, `${KEY_PREFIX}${userId}`);
}

/** Same lock, keyed on the owner of a refresh token, taken before the token row is read. No row, no lock. */
export async function lockCredentialsForRefreshToken(tx: Prisma.TransactionClient, tokenHash: string): Promise<void> {
  await tx.$executeRawUnsafe(
    `SELECT pg_advisory_xact_lock(hashtextextended($1 || user_id, 0)) FROM refresh_tokens WHERE token_hash = $2`,
    KEY_PREFIX,
    tokenHash,
  );
}

/**
 * Takes the credential lock and refuses unless the account's credential_version is still the one the request
 * authenticated with. Read on the same connection after the lock is held, so a reset either committed before (and is
 * seen here) or waits until this transaction commits (and then revokes what it created). Never waits for a second
 * connection while holding the lock.
 */
export async function lockAndCheckCredentialVersion(
  tx: Prisma.TransactionClient,
  userId: string,
  expected: number,
): Promise<void> {
  await lockCredentials(tx, userId);
  const row = await tx.user.findUnique({ where: { id: userId }, select: { credentialVersion: true } });
  if (row?.credentialVersion !== expected) throw new CredentialsChangedError();
}
