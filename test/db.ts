// One embedded PostgreSQL per test file (starting one takes seconds); every test gets it emptied.
// TEST_DATABASE_URL=postgres://… runs the tests against a server instead (use --test-concurrency=1).
import { after } from 'node:test';
import { openDatabase, type Db } from '../src/db/database.ts';

let shared: Promise<Db> | undefined;

after(async () => {
  if (shared) await (await shared).close();
});

/** The file's database with every table emptied (schema kept). */
export async function testDb(): Promise<Db> {
  shared ??= openDatabase(process.env.TEST_DATABASE_URL || 'memory://');
  const db = await shared;
  const tables = await db.prepare(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`).all<{ tablename: string }>();
  if (tables.length) await db.exec(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);
  return db;
}
