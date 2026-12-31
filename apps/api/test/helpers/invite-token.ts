// An ordinary (non-instance-admin) inviter never gets an invite's link or token, for any address (review of
// gap 9, 2026-12-18: withholding it only for new addresses told the inviter which addresses have an account). The
// link goes only to the invitee's mailbox, so a test that needs the invitee to accept reads the mailed token from the
// database by the invite id in the inviter's reply. Not a test file itself.
import pg from 'pg';
import { SUPER_CFG } from '../guests-helpers.ts';

let pool: pg.Pool | null = null;

/** The token mailed for the invite created by `res` (a create-invite reply: its body carries the invite id). */
export async function mailedInviteToken(res: { body: string } | { id: string }): Promise<string> {
  const id = 'id' in res ? res.id : (JSON.parse(res.body) as { id?: string }).id;
  if (!id) throw new Error(`no invite id in the reply: ${'body' in res ? res.body : ''}`);
  pool ??= new pg.Pool({ ...SUPER_CFG, max: 2, idleTimeoutMillis: 100, allowExitOnIdle: true });
  const { rows } = await pool.query<{ token: string }>(`SELECT token FROM invites WHERE id = $1`, [id]);
  if (!rows[0]) throw new Error(`invite ${id} not found`);
  return rows[0].token;
}
