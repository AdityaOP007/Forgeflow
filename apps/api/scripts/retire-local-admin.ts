import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { and, eq, ne } from 'drizzle-orm';
import { db, pool } from '../src/db/client.js';
import { auditLogs, users } from '../src/db/schema.js';

export const LOCAL_ADMIN_CLERK_ID = 'local-admin';

export interface RetireLocalAdminResult {
  retired: boolean;
  reason: string;
}

export async function retireLocalAdmin(): Promise<RetireLocalAdminResult> {
  const [otherAdmin] = await db
    .select({ id: users.id, clerk_id: users.clerk_id })
    .from(users)
    .where(and(eq(users.role, 'admin'), ne(users.clerk_id, LOCAL_ADMIN_CLERK_ID)))
    .limit(1);

  if (!otherAdmin) {
    throw new Error(
      'Refusing to retire local-admin: at least one other admin user must exist first'
    );
  }

  const [localAdmin] = await db
    .select()
    .from(users)
    .where(eq(users.clerk_id, LOCAL_ADMIN_CLERK_ID))
    .limit(1);

  if (!localAdmin) {
    return { retired: false, reason: 'local-admin user does not exist' };
  }

  if (localAdmin.role === 'viewer') {
    return { retired: false, reason: 'local-admin is already a viewer' };
  }

  await db.update(users).set({ role: 'viewer' }).where(eq(users.id, localAdmin.id));

  await db.insert(auditLogs).values({
    actor_id: otherAdmin.id,
    action: 'user.local_admin_retired',
    resource_type: 'user',
    resource_id: localAdmin.id,
  });

  return { retired: true, reason: 'demoted local-admin to viewer' };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, '../../../');
  dotenv.config({ path: path.join(repoRoot, 'apps/api/.env') });

  retireLocalAdmin()
    .then(async (res) => {
      console.log(`retire-local-admin: retired=${res.retired} (${res.reason})`);
      await pool.end();
    })
    .catch(async (err: Error) => {
      console.error(`Error: ${err.message}`);
      await pool.end();
      process.exit(1);
    });
}

