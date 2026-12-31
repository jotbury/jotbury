import pg from 'pg';
import { resolveDbConfig } from '../db-config.ts';

export interface WorkspaceLock {
  /** Throws when the lock is gone: the import then stops, and the one that may have started meanwhile goes on alone. */
  check(): Promise<void>;
  release(): Promise<void>;
}

/**
 * One import into a workspace at a time: two would undo each other's work. The lock hangs on a database connection of its
 * own, so it is gone as soon as the program is, however that ended, and it also holds between two computers. Throws when
 * somebody else has it.
 */
export async function lockWorkspace(workspaceId: string): Promise<WorkspaceLock> {
  const client = new pg.Client({ connectionString: resolveDbConfig(process.env).appUrl, query_timeout: 30_000 });
  client.on('error', () => undefined); // the connection broke: check() says so
  await client.connect();
  const { rows } = await client.query<{ free: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS free', [`notion-import:${workspaceId}`]);
  if (!rows[0].free) {
    await client.end();
    throw Object.assign(new Error('another import into this workspace is running'), { code: 'import_already_running' });
  }
  return {
    // The lock lives as long as this session does: a session that answers still has it.
    check: () =>
      client.query('SELECT 1').then(
        () => undefined,
        () => Promise.reject(Object.assign(new Error('the connection that holds the lock is gone'), { code: 'import_lock_lost' })),
      ),
    release: () => client.end(),
  };
}
