// PostgreSQL. Production connects to a server (DATABASE_URL=postgres://…); local development and
// tests use embedded PostgreSQL (PGlite), so there is one SQL dialect everywhere.
// Queries keep SQLite-style `?` placeholders; they are numbered before they reach PostgreSQL.

import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

const BASELINE = `
  CREATE TABLE users (
      id          TEXT PRIMARY KEY,
      email       TEXT NOT NULL UNIQUE,
      created_at  TEXT NOT NULL,
      password_hash TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      email_verified_at TEXT,
      disabled_at TEXT,
      totp_secret TEXT,
      totp_pending_secret TEXT,
      totp_last_step BIGINT,
      max_cards BIGINT,
      max_single_use_cards BIGINT,
      security_password_hash TEXT,
      referrer_id TEXT,
      referred_at TEXT,
      referred_coupon_id TEXT,
      commission_bps BIGINT);

  CREATE TABLE cardholders (
      id                      TEXT PRIMARY KEY,
      user_id                 TEXT NOT NULL REFERENCES users(id),
      provider                TEXT NOT NULL,
      provider_cardholder_id  TEXT NOT NULL,
      type                    TEXT NOT NULL,
      email                   TEXT NOT NULL,
      status                  TEXT NOT NULL,
      raw_status              TEXT NOT NULL,
      created_at              TEXT NOT NULL,
      updated_at              TEXT NOT NULL,
      upgrade_requested_at TEXT,
      sync_error TEXT,
      UNIQUE (provider, provider_cardholder_id)
    );

  CREATE TABLE card_products (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT,
      bin         TEXT,
      enabled     BIGINT NOT NULL DEFAULT 1,
      sort_order  BIGINT NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      provider TEXT,
      card_types TEXT NOT NULL DEFAULT 'ALL',
      limits_json TEXT,
      require_kyc BIGINT NOT NULL DEFAULT 0);

  CREATE TABLE cards (
      id                TEXT PRIMARY KEY,
      user_id           TEXT NOT NULL REFERENCES users(id),
      cardholder_id     TEXT NOT NULL REFERENCES cardholders(id),
      provider          TEXT NOT NULL,
      provider_card_id  TEXT,
      idempotency_key   TEXT NOT NULL UNIQUE,
      status            TEXT NOT NULL,
      raw_status        TEXT,
      form_factor       TEXT NOT NULL,
      funding_mode      TEXT NOT NULL DEFAULT 'PREFUNDED',  -- PREFUNDED | WALLET
      currency          TEXT NOT NULL,
      allocated_amount  BIGINT NOT NULL,
      controls_json     TEXT NOT NULL,
      masked_pan        TEXT,
      brand             TEXT,
      nickname          TEXT,
      failure_reason    TEXT,
      settled_at        TEXT,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL,
      product_id TEXT REFERENCES card_products(id),
      issue_fee BIGINT NOT NULL DEFAULT 0,
      single_use BIGINT NOT NULL DEFAULT 0,
      deleted_at TEXT,
      coupon_id TEXT,
      UNIQUE (provider, provider_card_id)
    );

  CREATE TABLE wallets (
      user_id    TEXT NOT NULL REFERENCES users(id),
      currency   TEXT NOT NULL,
      available  BIGINT NOT NULL DEFAULT 0,
      reserved   BIGINT NOT NULL DEFAULT 0 CHECK (reserved >= 0),
      held       BIGINT NOT NULL DEFAULT 0 CHECK (held >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, currency)
    );

  CREATE TABLE ledger_entries (
      id               TEXT PRIMARY KEY,
      seq BIGSERIAL UNIQUE,  -- insertion order (tie-break for equal timestamps)
      user_id          TEXT NOT NULL,
      currency         TEXT NOT NULL,
      type             TEXT NOT NULL,  -- see LedgerEntryType
      available_delta  BIGINT NOT NULL,
      reserved_delta   BIGINT NOT NULL,
      held_delta       BIGINT NOT NULL DEFAULT 0,
      card_id          TEXT,
      reference        TEXT UNIQUE,     -- idempotency for externally triggered entries
      created_at       TEXT NOT NULL,
      note TEXT);

  CREATE TABLE card_transactions (
      id                       TEXT PRIMARY KEY,
      card_id                  TEXT NOT NULL REFERENCES cards(id),
      user_id                  TEXT NOT NULL,
      provider                 TEXT NOT NULL,
      provider_transaction_id  TEXT NOT NULL,
      currency                 TEXT NOT NULL,
      status                   TEXT NOT NULL,  -- PENDING | CLEARED | REVERSED | EXPIRED | DECLINED | REFUNDED
      held_amount              BIGINT NOT NULL DEFAULT 0,  -- currently held on the wallet (WALLET cards)
      authorized_amount        BIGINT NOT NULL DEFAULT 0,
      captured_amount          BIGINT NOT NULL DEFAULT 0,
      refunded_amount          BIGINT NOT NULL DEFAULT 0,
      merchant_name            TEXT,
      merchant_mcc             TEXT,
      merchant_country         TEXT,
      needs_review             BIGINT NOT NULL DEFAULT 0,
      review_note              TEXT,
      created_at               TEXT NOT NULL,
      updated_at               TEXT NOT NULL,
      merchant_currency TEXT,
      fx_fee_bps BIGINT,
      fee_amount BIGINT NOT NULL DEFAULT 0,
      resolved_at TEXT,
      resolved_by TEXT,
      UNIQUE (provider, provider_transaction_id)
    );

  CREATE TABLE transaction_events (
      provider             TEXT NOT NULL,
      provider_event_id    TEXT NOT NULL,
      card_transaction_id  TEXT NOT NULL REFERENCES card_transactions(id),
      type                 TEXT NOT NULL,
      subtype              TEXT NOT NULL,
      result               TEXT NOT NULL,
      category             TEXT,
      amount               BIGINT NOT NULL,
      currency             TEXT NOT NULL,
      failure_reason       TEXT,
      occurred_at          TEXT NOT NULL,
      created_at           TEXT NOT NULL,
      PRIMARY KEY (provider, provider_event_id)
    );

  CREATE TABLE auth_decisions (
      provider             TEXT NOT NULL,
      request_id           TEXT NOT NULL,
      card_id              TEXT,
      card_transaction_id  TEXT,
      approved             BIGINT NOT NULL,
      reason               TEXT NOT NULL,
      amount               BIGINT NOT NULL,
      currency             TEXT,
      held_amount          BIGINT NOT NULL DEFAULT 0,
      created_at           TEXT NOT NULL,
      PRIMARY KEY (provider, request_id)
    );

  CREATE TABLE webhook_events (
      provider      TEXT NOT NULL,
      event_id      TEXT NOT NULL,
      type          TEXT NOT NULL,
      payload       TEXT NOT NULL,
      received_at   TEXT NOT NULL,
      processed_at  TEXT,
      last_error    TEXT,
      PRIMARY KEY (provider, event_id)
    );

  CREATE TABLE sessions (
      token_hash  TEXT PRIMARY KEY,           -- sha256 of the cookie value; the raw token is never stored
      user_id     TEXT NOT NULL REFERENCES users(id),
      expires_at  TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      elevated_until TEXT);

  CREATE TABLE auth_tokens (
      id          TEXT PRIMARY KEY,
      token_hash  TEXT NOT NULL UNIQUE,
      user_id     TEXT NOT NULL REFERENCES users(id),
      purpose     TEXT NOT NULL,       -- verify_email | reset_password | step_up
      expires_at  TEXT NOT NULL,
      used_at     TEXT,
      attempts    BIGINT NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL
    );

  CREATE TABLE email_outbox (
      id          TEXT PRIMARY KEY,
      seq BIGSERIAL UNIQUE,  -- insertion order (tie-break for equal timestamps)
      user_id     TEXT,
      to_email    TEXT NOT NULL,
      purpose     TEXT NOT NULL,
      subject     TEXT NOT NULL,
      body_text   TEXT,                -- kept only when no real transport is configured (dev)
      status      TEXT NOT NULL,       -- LOGGED | SENT | FAILED
      error       TEXT,
      created_at  TEXT NOT NULL
    );

  CREATE TABLE fee_rules (
      id            TEXT PRIMARY KEY,
      kind          TEXT NOT NULL,
      product_id    TEXT REFERENCES card_products(id),
      currency      TEXT,
      user_id       TEXT REFERENCES users(id),
      fixed_amount  BIGINT NOT NULL DEFAULT 0 CHECK (fixed_amount >= 0),
      rate_bps      BIGINT NOT NULL DEFAULT 0 CHECK (rate_bps >= 0 AND rate_bps <= 10000),
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );

  CREATE TABLE admin_audit (
      id           TEXT PRIMARY KEY,
      seq BIGSERIAL UNIQUE,  -- insertion order (tie-break for equal timestamps)
      admin_id     TEXT NOT NULL,
      action       TEXT NOT NULL,
      target_type  TEXT,
      target_id    TEXT,
      detail_json  TEXT,
      ip           TEXT,
      created_at   TEXT NOT NULL
    );

  CREATE TABLE settings (
      key         TEXT PRIMARY KEY,
      value_json  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      updated_by  TEXT
    );

  CREATE TABLE deposit_orders (
      id                 TEXT PRIMARY KEY,
      seq BIGSERIAL UNIQUE,  -- insertion order (tie-break for equal timestamps)
      user_id            TEXT NOT NULL REFERENCES users(id),
      gateway            TEXT NOT NULL,
      currency           TEXT NOT NULL,
      amount             BIGINT NOT NULL CHECK (amount > 0),   -- minor units, credited to the wallet (before deposit fee)
      status             TEXT NOT NULL,                         -- CREATING | PENDING | PAID | EXPIRED | FAILED
      provider_trade_id  TEXT,
      pay_url            TEXT,
      pay_address        TEXT,
      pay_amount         TEXT,                                  -- crypto amount to send, as the gateway quoted it
      pay_method         TEXT,                                  -- e.g. usdt.trc20
      tx_id              TEXT,
      failure_reason     TEXT,
      expires_at         TEXT,
      paid_at            TEXT,
      paid_by            TEXT,                                  -- 'gateway' | admin id (manual)
      created_at         TEXT NOT NULL,
      updated_at         TEXT NOT NULL,
      fee BIGINT);

  CREATE TABLE kyc_submissions (
      id              TEXT PRIMARY KEY,
      seq BIGSERIAL UNIQUE,  -- insertion order (tie-break for equal timestamps)
      user_id         TEXT NOT NULL REFERENCES users(id),
      status          TEXT NOT NULL,         -- PENDING | APPROVED | REJECTED
      full_name       TEXT NOT NULL,         -- for admin lists; the full identity is in identity_sealed
      id_type         TEXT NOT NULL,
      country         TEXT NOT NULL,
      identity_sealed TEXT NOT NULL,
      reject_reason   TEXT,
      reviewed_by     TEXT,
      reviewed_at     TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );

  CREATE TABLE kyc_documents (
      id             TEXT PRIMARY KEY,
      seq BIGSERIAL UNIQUE,  -- insertion order (tie-break for equal timestamps)
      submission_id  TEXT NOT NULL REFERENCES kyc_submissions(id),
      kind           TEXT NOT NULL,          -- ID_FRONT | ID_BACK | SELFIE | PROOF_OF_ADDRESS
      mime           TEXT NOT NULL,
      size           BIGINT NOT NULL,
      sha256         TEXT NOT NULL,
      data_sealed    BYTEA NOT NULL,
      created_at     TEXT NOT NULL
    );

  CREATE TABLE channels (
      name           TEXT PRIMARY KEY,        -- used as cards.provider / cardholders.provider and in webhook URLs
      type           TEXT NOT NULL,           -- airwallex | mock
      display_name   TEXT NOT NULL,
      config_sealed  TEXT NOT NULL,           -- adapter options as JSON, sealed (holds API keys)
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );

  CREATE TABLE channel_state (
      name          TEXT PRIMARY KEY,
      enabled       BIGINT NOT NULL DEFAULT 1,
      display_name  TEXT,
      sort_order    BIGINT NOT NULL DEFAULT 0,
      updated_at    TEXT NOT NULL,
      single_use BIGINT);

  CREATE TABLE coupons (
      id               TEXT PRIMARY KEY,
      code             TEXT NOT NULL UNIQUE,   -- upper case
      name             TEXT NOT NULL,
      discount_type    TEXT NOT NULL,          -- FREE | FIXED | PERCENT (of the issue fee)
      amount           BIGINT NOT NULL DEFAULT 0,  -- FIXED: minor units of \`currency\`
      percent_bps      BIGINT NOT NULL DEFAULT 0,  -- PERCENT: 10000 = 100%
      currency         TEXT,                   -- FIXED: required; otherwise an optional restriction
      product_id       TEXT,                   -- only this card product (NULL = any)
      max_uses         BIGINT NOT NULL DEFAULT 0,  -- all users together; 0 = unlimited
      per_user_limit   BIGINT NOT NULL DEFAULT 1,  -- 0 = unlimited
      starts_at        TEXT,
      expires_at       TEXT,
      enabled          BIGINT NOT NULL DEFAULT 1,
      referrer_id      TEXT,                   -- users bound to this referrer when they use the coupon
      note             TEXT,
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );

  CREATE TABLE coupon_redemptions (
      id           TEXT PRIMARY KEY,
      coupon_id    TEXT NOT NULL REFERENCES coupons(id),
      user_id      TEXT NOT NULL,
      card_id      TEXT NOT NULL UNIQUE,
      currency     TEXT NOT NULL,
      fee_before   BIGINT NOT NULL,
      discount     BIGINT NOT NULL,
      released_at  TEXT,                       -- the card failed to issue: the use no longer counts
      created_at   TEXT NOT NULL
    );

  CREATE TABLE commissions (
      id            TEXT PRIMARY KEY,
      seq BIGSERIAL UNIQUE,  -- insertion order (tie-break for equal timestamps)
      referrer_id   TEXT NOT NULL,
      user_id       TEXT NOT NULL,             -- the referred user who paid (or got back) the fee
      currency      TEXT NOT NULL,
      kind          TEXT NOT NULL,             -- issue | deposit | fx
      fee_entry_id  TEXT NOT NULL UNIQUE,      -- the FEE / FEE_REFUND ledger entry
      fee_amount    BIGINT NOT NULL,          -- > 0 fee paid, < 0 fee refunded
      rate_bps      BIGINT NOT NULL,
      amount        BIGINT NOT NULL,          -- > 0 commission, < 0 clawed back
      card_id       TEXT,
      created_at    TEXT NOT NULL
    );

  CREATE INDEX idx_cardholders_user ON cardholders(user_id);

  CREATE INDEX idx_cards_user ON cards(user_id);

  CREATE INDEX idx_ledger_user ON ledger_entries(user_id, currency);

  CREATE INDEX idx_card_tx_card ON card_transactions(card_id, created_at);

  CREATE INDEX idx_card_tx_user ON card_transactions(user_id, created_at);

  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE INDEX idx_auth_tokens_user ON auth_tokens(user_id, purpose);

  CREATE INDEX idx_outbox_to ON email_outbox(to_email, created_at);

  CREATE UNIQUE INDEX ux_fee_rules ON fee_rules(kind, COALESCE(product_id, ''), COALESCE(currency, ''), COALESCE(user_id, ''));

  CREATE INDEX idx_audit_created ON admin_audit(created_at);

  CREATE INDEX idx_deposit_orders_user ON deposit_orders(user_id, created_at);

  CREATE INDEX idx_deposit_orders_status ON deposit_orders(status, created_at);

  CREATE UNIQUE INDEX ux_deposit_orders_trade ON deposit_orders(gateway, provider_trade_id) WHERE provider_trade_id IS NOT NULL;

  CREATE INDEX idx_kyc_user ON kyc_submissions(user_id, created_at);

  CREATE INDEX idx_kyc_status ON kyc_submissions(status, created_at);

  CREATE INDEX idx_kyc_docs ON kyc_documents(submission_id);

  CREATE INDEX idx_redemptions_coupon ON coupon_redemptions(coupon_id, user_id);

  CREATE INDEX idx_users_referrer ON users(referrer_id);

  CREATE INDEX idx_commissions_referrer ON commissions(referrer_id, created_at);

  CREATE INDEX idx_commissions_user ON commissions(user_id, card_id);
`;

export const MIGRATIONS: string[] = [
  // v1: baseline (the schema SQLite had reached at its v14).
  BASELINE,
];

export interface RunResult {
  changes: number;
}

/** A query with `?` placeholders. Inside db.transaction() it runs on that transaction's connection. */
export interface Statement {
  get<T = Record<string, unknown>>(...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(...params: unknown[]): Promise<T[]>;
  run(...params: unknown[]): Promise<RunResult>;
}

interface Conn {
  query(sql: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[]; changes: number }>;
  exec(sql: string): Promise<void>;
}

interface Backend {
  /** Runs fn on one connection inside BEGIN / COMMIT, after every other write transaction. */
  transaction<T>(fn: (conn: Conn) => Promise<T>): Promise<T>;
  conn: Conn;
  close(): Promise<void>;
}

/** `?` → `$1, $2, …` (outside quoted strings), so the SQL reads like it did on SQLite. */
export function numberParams(sql: string): string {
  let out = '';
  let n = 0;
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '?') {
      out += `$${++n}`;
      continue;
    }
    out += ch;
  }
  return out;
}

// Write transactions are serialized with one advisory lock, which keeps the guarantee the code was
// written against on SQLite (BEGIN IMMEDIATE): a balance read inside a transaction stays true until it commits.
const TX_LOCK = 7_316_001;

export class Db {
  private readonly backend: Backend;
  private readonly current = new AsyncLocalStorage<Conn>();
  private readonly cache = new Map<string, string>();
  readonly kind: 'postgres' | 'pglite';

  constructor(backend: Backend, kind: 'postgres' | 'pglite') {
    this.backend = backend;
    this.kind = kind;
  }

  private conn(): Conn {
    return this.current.getStore() ?? this.backend.conn;
  }

  private sql(sql: string): string {
    let s = this.cache.get(sql);
    if (s === undefined) {
      s = numberParams(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  prepare(sql: string): Statement {
    const text = this.sql(sql);
    const q = (params: unknown[]) => this.conn().query(text, params.map((p) => (p === undefined ? null : p)));
    return {
      get: async <T>(...params: unknown[]) => (await q(params)).rows[0] as T | undefined,
      all: async <T>(...params: unknown[]) => (await q(params)).rows as T[],
      run: async (...params: unknown[]) => ({ changes: (await q(params)).changes }),
    };
  }

  /** Runs one or more statements without parameters. */
  exec(sql: string): Promise<void> {
    return this.conn().exec(sql);
  }

  /** Runs fn in a transaction (or in the one already open). Rolls back if fn throws. */
  transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.current.getStore()) return fn();
    return this.backend.transaction((conn) => this.current.run(conn, fn));
  }

  get inTransaction(): boolean {
    return this.current.getStore() !== undefined;
  }

  close(): Promise<void> {
    return this.backend.close();
  }
}

// BIGINT (COUNT, amounts) and NUMERIC (SUM of BIGINT) come back as numbers, as they did from SQLite.
// Amounts are minor units, far inside Number's exact integer range.
const INT8 = 20;
const NUMERIC = 1700;
pg.types.setTypeParser(INT8, (v) => Number(v));
pg.types.setTypeParser(NUMERIC, (v) => Number(v));

function postgresBackend(url: string): Backend {
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.DATABASE_POOL_SIZE ?? 10) });
  const wrap = (c: pg.Pool | pg.PoolClient): Conn => ({
    async query(sql, params) {
      const r = await c.query(sql, params);
      return { rows: r.rows, changes: r.rowCount ?? 0 };
    },
    async exec(sql) {
      await c.query(sql);
    },
  });
  return {
    conn: wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [TX_LOCK]);
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function pgliteBackend(dataDir: string | undefined): Promise<Backend> {
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const db = await PGlite.create(dataDir, { parsers: { [INT8]: (v: string) => Number(v), [NUMERIC]: (v: string) => Number(v) } });
  const wrap = (c: Pick<PGlite, 'query' | 'exec'>): Conn => ({
    async query(sql, params) {
      const r = await c.query<Record<string, unknown>>(sql, params);
      return { rows: r.rows, changes: r.affectedRows ?? 0 };
    },
    async exec(sql) {
      await c.exec(sql);
    },
  });
  return {
    conn: wrap(db),
    // PGlite has one connection; its transaction() keeps every other query out until it ends.
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx))),
    close: () => db.close(),
  };
}

/**
 * Opens the database and brings its schema up to date.
 *   postgres://… — a PostgreSQL server (production).
 *   a folder path — embedded PostgreSQL (PGlite) kept in that folder (local development).
 *   memory:// — embedded, in memory (tests).
 */
export async function openDatabase(url: string): Promise<Db> {
  const db = /^postgres(ql)?:\/\//.test(url)
    ? new Db(postgresBackend(url), 'postgres')
    : new Db(await pgliteBackend(url === 'memory://' ? undefined : url), 'pglite');
  try {
    if (db.kind === 'postgres') {
      // Names, addresses and messages are stored in Chinese and other scripts.
      const enc = await db.prepare('SHOW server_encoding').get<{ server_encoding: string }>();
      if (enc?.server_encoding !== 'UTF8') {
        throw new Error(`The database must use UTF8 encoding, not ${enc?.server_encoding}. Create it with: CREATE DATABASE <name> ENCODING 'UTF8' TEMPLATE template0;`);
      }
    }
    await migrate(db);
  } catch (err) {
    await db.close().catch(() => {});
    throw err;
  }
  return db;
}

async function migrate(db: Db): Promise<void> {
  await db.transaction(async () => {
    await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    const row = await db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get<{ v: number }>();
    for (let v = Number(row?.v ?? 0); v < MIGRATIONS.length; v++) {
      await db.exec(MIGRATIONS[v]!);
      await db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(v + 1, nowIso());
    }
  });
}

/** DATABASE_URL, else the embedded database folder under DATA_DIR (default ./data/pg). */
export function databaseUrlFromEnv(env: Record<string, string | undefined> = process.env): string {
  return env.DATABASE_URL || `${(env.DATA_DIR || './data').replace(/[\\/]$/, '')}/pg`;
}

/** Runs fn inside a transaction (joins the one already open). */
export function transaction<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  return db.transaction(fn);
}

export function nowIso(): string {
  return new Date().toISOString();
}
