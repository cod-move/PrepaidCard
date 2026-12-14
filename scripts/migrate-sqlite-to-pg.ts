// One-off move of an existing SQLite database (versions before PostgreSQL) into PostgreSQL.
//
//   npm run db:import-sqlite -- ./data/app.db
//
// Target: DATABASE_URL from .env (or the embedded database under DATA_DIR). Stop the app first.
// The SQLite file is brought up to its last schema version (as the old app did on start), then every
// table is copied in one transaction, in insertion order. Refuses a target that already has data.
// Afterwards row counts and wallet / ledger totals are compared; any difference rolls everything back.

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { databaseUrlFromEnv, openDatabase } from '../src/db/database.ts';
import { SQLITE_MIGRATIONS } from './sqlite-legacy-schema.ts';

// Parents before children (foreign keys are checked on insert).
const TABLES = [
  'users', 'card_products', 'cardholders', 'cards', 'wallets', 'ledger_entries', 'card_transactions', 'transaction_events',
  'auth_decisions', 'webhook_events', 'sessions', 'auth_tokens', 'email_outbox', 'fee_rules', 'admin_audit', 'settings',
  'deposit_orders', 'kyc_submissions', 'kyc_documents', 'channels', 'channel_state', 'coupons', 'coupon_redemptions', 'commissions',
];

const file = process.argv[2];
if (!file || !existsSync(file)) {
  console.error('Usage: npm run db:import-sqlite -- <path to the SQLite file, e.g. ./data/app.db>');
  process.exit(1);
}
const target = databaseUrlFromEnv();
console.log(`SQLite:     ${file}`);
console.log(`PostgreSQL: ${target.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@')}`);

// ---- 1. SQLite up to date ----
const lite = new DatabaseSync(file);
lite.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
const version = Number((lite.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
if (version > SQLITE_MIGRATIONS.length) {
  console.error(`SQLite schema v${version} is newer than this script knows (v${SQLITE_MIGRATIONS.length}).`);
  process.exit(1);
}
for (let v = version; v < SQLITE_MIGRATIONS.length; v++) {
  lite.exec('BEGIN IMMEDIATE');
  try {
    lite.exec(SQLITE_MIGRATIONS[v]!);
    lite.exec(`PRAGMA user_version = ${v + 1}`);
    lite.exec('COMMIT');
  } catch (err) {
    lite.exec('ROLLBACK');
    throw err;
  }
}
if (version < SQLITE_MIGRATIONS.length) console.log(`SQLite schema upgraded v${version} → v${SQLITE_MIGRATIONS.length}`);
const liteTables = new Set((lite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name));
const unknown = [...liteTables].filter((t) => !TABLES.includes(t) && !t.startsWith('sqlite_'));
if (unknown.length) console.warn(`Not copied (no such table in PostgreSQL): ${unknown.join(', ')}`);

// ---- 2. copy ----
const pg = await openDatabase(target);
try {
  for (const t of TABLES) {
    const r = await pg.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get<{ n: number }>();
    if (r!.n > 0) throw new Error(`PostgreSQL table ${t} already has ${r!.n} rows. Import only into an empty database.`);
  }

  const counts: Record<string, number> = {};
  await pg.transaction(async () => {
    for (const t of TABLES) {
      if (!liteTables.has(t)) continue;
      const pgCols = (await pg.prepare(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position`)
        .all<{ column_name: string }>(t)).map((c) => c.column_name).filter((c) => c !== 'seq');
      const liteCols = new Set((lite.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name));
      const missing = [...liteCols].filter((c) => !pgCols.includes(c));
      if (missing.length) throw new Error(`${t}: columns ${missing.join(', ')} have no place in PostgreSQL`);
      const cols = pgCols.filter((c) => liteCols.has(c));
      const batch = Math.max(1, Math.floor(30_000 / cols.length));
      const rows = lite.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM ${t} ORDER BY rowid`).all() as Array<Record<string, unknown>>;
      for (let i = 0; i < rows.length; i += batch) {
        const chunk = rows.slice(i, i + batch);
        const values = chunk.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ');
        const params = chunk.flatMap((row) => cols.map((c) => {
          const v = row[c];
          return v instanceof Uint8Array ? Buffer.from(v) : typeof v === 'bigint' ? Number(v) : v;
        }));
        await pg.prepare(`INSERT INTO ${t} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES ${values}`).run(...params);
      }
      counts[t] = rows.length;
      console.log(`  ${t.padEnd(20)} ${rows.length}`);
    }

    // ---- 3. check ----
    for (const [t, n] of Object.entries(counts)) {
      const r = await pg.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get<{ n: number }>();
      if (r!.n !== n) throw new Error(`${t}: copied ${n} rows but PostgreSQL has ${r!.n}`);
    }
    const sums = {
      wallets: 'SELECT currency, SUM(available) AS a, SUM(reserved) AS b, SUM(held) AS c FROM wallets GROUP BY currency ORDER BY currency',
      ledger: 'SELECT currency, SUM(available_delta) AS a, SUM(reserved_delta) AS b, SUM(held_delta) AS c FROM ledger_entries GROUP BY currency ORDER BY currency',
    };
    for (const [name, sql] of Object.entries(sums)) {
      const a = JSON.stringify((lite.prepare(sql).all() as unknown[]).map((r) => Object.values(r as object).map(String)));
      const b = JSON.stringify((await pg.prepare(sql).all()).map((r) => Object.values(r).map(String)));
      if (a !== b) throw new Error(`${name} totals differ after the copy:\n  SQLite:     ${a}\n  PostgreSQL: ${b}`);
    }
  });
  console.log('Done: row counts, wallet balances and ledger totals match.');
} catch (err) {
  console.error(`Import failed, nothing was written: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await pg.close();
  lite.close();
}
