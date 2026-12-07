// Creates (or promotes) the admin account. Usage: npm run admin:create
// Reads ADMIN_EMAIL / ADMIN_PASSWORD / DATABASE_PATH from .env. Safe to run against a live server's DB.

import { nowIso, openDatabase } from '../src/db/database.ts';
import { hashPassword, validatePassword } from '../src/services/auth.ts';
import { UserService } from '../src/services/users.ts';

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD;
if (!email || !password) {
  console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD in .env first.');
  process.exit(1);
}
validatePassword(password);

const db = openDatabase(process.env.DATABASE_PATH ?? './data/app.db');
const users = new UserService(db);
const user = users.findByEmail(email) ?? users.create(email);
db.prepare('UPDATE users SET password_hash = ?, role = ?, email_verified_at = COALESCE(email_verified_at, ?), disabled_at = NULL WHERE id = ?')
  .run(await hashPassword(password), 'admin', nowIso(), user.id);
db.close();
console.log(`Admin ready: ${email}  →  http://localhost:${process.env.PORT ?? 3000}/admin/`);
