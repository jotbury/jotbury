// One-time admin provisioning: create the owner account + personal workspace, flagged for a forced
// password reset on first login. Idempotent — safe to re-run (an existing user is left as-is).
// Run on the server with ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME set, e.g.:
//   ADMIN_EMAIL=... ADMIN_PASSWORD=*** ADMIN_NAME=... node scripts/create-admin.ts
import { appAuthPrisma } from '../src/db.ts';
import { hashPassword } from '../src/auth/password.ts';

const email = process.env.ADMIN_EMAIL;
const password = process.env.ADMIN_PASSWORD;
const name = process.env.ADMIN_NAME ?? email?.split('@')[0] ?? 'Admin';

if (!email || !password) {
  console.error('ADMIN_EMAIL and ADMIN_PASSWORD must be set');
  process.exit(1);
}

async function main(): Promise<void> {
  const existing = await appAuthPrisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`user ${email} already exists (id=${existing.id}) — no changes made`);
    return;
  }
  const passwordHash = await hashPassword(password);
  // Atomic: user + personal workspace + owner membership in ONE transaction. If the bootstrap
  // fails, the user row is rolled back too, so a rerun recreates the complete provisioned state
  // (no half-provisioned user that a rerun would skip).
  const user = await appAuthPrisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: { email, passwordHash, name, mustChangePassword: true },
    });
    // The same trusted DB function register() uses (runs as the table owner).
    await tx.$queryRawUnsafe(`SELECT public.bootstrap_user_workspace($1, $2)`, created.id, name);
    return created;
  });
  console.log(
    `created ${email} (id=${user.id}) with a personal workspace + owner role; forced password reset on first login`,
  );
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
