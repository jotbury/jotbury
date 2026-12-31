// A database function that is refused or missing, for the server of this test file only. REVOKE, or ALTER FUNCTION ...
// RENAME, takes it away from every other test file and run that uses the same database at that moment, and theirs fail.
import { Prisma, PrismaClient } from '@prisma/client';
import { appUserPrisma } from '../../src/db.ts';

type Ask = (this: unknown, sql: unknown, ...values: unknown[]) => Promise<unknown>;
const ASKS = ['$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe'] as const;
type Client = Record<(typeof ASKS)[number], Ask>;

/**
 * Runs `during`. Until it is over, what this server asks the database with `name` in it is
 * - 'refused': an error of the database, the one it gives when the app role has no right to the function;
 * - 'missing': asked for a function that is not there, as before rls.sql is applied.
 * A function that the database calls by itself, in a trigger or a policy, is not concerned.
 */
export async function withoutFunction<T>(name: string, how: 'refused' | 'missing', during: () => Promise<T>): Promise<T> {
  const named = new RegExp(`\\b${name}\\b`, 'g');
  const renamed = (part: string) => part.replace(named, `${name}_not_yet`);
  const refusal = `DO $$ BEGIN RAISE insufficient_privilege USING MESSAGE = 'permission denied for function ${name}'; END $$`;
  const real = PrismaClient.prototype as unknown as Client;
  const client = appUserPrisma as unknown as Partial<Client>;
  for (const key of ASKS) {
    // The client of a transaction has it from here, too: `this` is the one that is asked.
    client[key] = function (first, ...values) {
      const sql = typeof first === 'string' ? undefined : Array.isArray(first) ? Prisma.sql(first, ...values) : (first as Prisma.Sql);
      const text = sql ? sql.strings.join('?') : (first as string);
      if (text.search(named) < 0) return real[key].call(this, first, ...values);
      if (how === 'refused') return real.$executeRawUnsafe.call(this, refusal);
      return sql ? real[key].call(this, Prisma.sql(sql.strings.map(renamed), ...sql.values)) : real[key].call(this, renamed(text), ...values);
    };
  }
  try {
    return await during();
  } finally {
    for (const key of ASKS) delete client[key];
  }
}
