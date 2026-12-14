// Creates (or promotes) the admin account. Usage: npm run admin:create
// Reads ADMIN_EMAIL / ADMIN_PASSWORD / DATABASE_URL (or DATA_DIR) from .env. Safe to run against a live
// PostgreSQL server; the embedded development database can only be opened while the app is stopped.

import { databaseUrlFromEnv, nowIso, openDatabase } from '../src/db/database.ts';
import { hashPassword, validatePassword } from '../src/services/auth.ts';
import { UserService } from '../src/services/users.ts';

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD;
if (!email || !password) {
  console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD in .env first.');
  process.exit(1);
}
validatePassword(password);

const db = await openDatabase(databaseUrlFromEnv());
const users = new UserService(db);
const user = await users.findByEmail(email) ?? await users.create(email);
await db.prepare('UPDATE users SET password_hash = ?, role = ?, email_verified_at = COALESCE(email_verified_at, ?), disabled_at = NULL WHERE id = ?')
  .run(await hashPassword(password), 'admin', nowIso(), user.id);
await db.close();
console.log(`Admin ready: ${email}  →  http://localhost:${process.env.PORT ?? 3000}/admin/`);
