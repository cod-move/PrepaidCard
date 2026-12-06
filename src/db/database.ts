// SQLite via Node's built-in node:sqlite (no native build step). Synchronous API: every
// transaction below runs without yielding the event loop, so balance checks + writes are atomic.
// Swap for Postgres when you outgrow a single process; repositories are the only callers.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id          TEXT PRIMARY KEY,
    email       TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL
  );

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
    UNIQUE (provider, provider_cardholder_id)
  );
  CREATE INDEX idx_cardholders_user ON cardholders(user_id);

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
    allocated_amount  INTEGER NOT NULL,
    controls_json     TEXT NOT NULL,
    masked_pan        TEXT,
    brand             TEXT,
    nickname          TEXT,
    failure_reason    TEXT,
    settled_at        TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    UNIQUE (provider, provider_card_id)
  );
  CREATE INDEX idx_cards_user ON cards(user_id);

  -- Per-user, per-currency balance.
  --   available: spendable. May go negative only when the network forces a debit we did not approve
  --              (e.g. upstream default action / offline clearing) — such users are in overdraft.
  --   reserved:  allocated to PREFUNDED cards.
  --   held:      pending authorizations on WALLET cards.
  CREATE TABLE wallets (
    user_id    TEXT NOT NULL REFERENCES users(id),
    currency   TEXT NOT NULL,
    available  INTEGER NOT NULL DEFAULT 0,
    reserved   INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
    held       INTEGER NOT NULL DEFAULT 0 CHECK (held >= 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, currency)
  );

  -- Append-only journal. Every wallet mutation writes exactly one row.
  CREATE TABLE ledger_entries (
    id               TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL,
    currency         TEXT NOT NULL,
    type             TEXT NOT NULL,  -- see LedgerEntryType
    available_delta  INTEGER NOT NULL,
    reserved_delta   INTEGER NOT NULL,
    held_delta       INTEGER NOT NULL DEFAULT 0,
    card_id          TEXT,
    reference        TEXT UNIQUE,     -- idempotency for externally triggered entries
    created_at       TEXT NOT NULL
  );
  CREATE INDEX idx_ledger_user ON ledger_entries(user_id, currency);

  -- One card payment (auth → clearing/reversal/refund), keyed by the upstream's transaction id.
  CREATE TABLE card_transactions (
    id                       TEXT PRIMARY KEY,
    card_id                  TEXT NOT NULL REFERENCES cards(id),
    user_id                  TEXT NOT NULL,
    provider                 TEXT NOT NULL,
    provider_transaction_id  TEXT NOT NULL,
    currency                 TEXT NOT NULL,
    status                   TEXT NOT NULL,  -- PENDING | CLEARED | REVERSED | EXPIRED | DECLINED | REFUNDED
    held_amount              INTEGER NOT NULL DEFAULT 0,  -- currently held on the wallet (WALLET cards)
    authorized_amount        INTEGER NOT NULL DEFAULT 0,
    captured_amount          INTEGER NOT NULL DEFAULT 0,
    refunded_amount          INTEGER NOT NULL DEFAULT 0,
    merchant_name            TEXT,
    merchant_mcc             TEXT,
    merchant_country         TEXT,
    needs_review             INTEGER NOT NULL DEFAULT 0,
    review_note              TEXT,
    created_at               TEXT NOT NULL,
    updated_at               TEXT NOT NULL,
    UNIQUE (provider, provider_transaction_id)
  );
  CREATE INDEX idx_card_tx_card ON card_transactions(card_id, created_at);
  CREATE INDEX idx_card_tx_user ON card_transactions(user_id, created_at);

  -- Every network message applied to a card_transaction. PK makes event application idempotent.
  CREATE TABLE transaction_events (
    provider             TEXT NOT NULL,
    provider_event_id    TEXT NOT NULL,
    card_transaction_id  TEXT NOT NULL REFERENCES card_transactions(id),
    type                 TEXT NOT NULL,
    subtype              TEXT NOT NULL,
    result               TEXT NOT NULL,
    category             TEXT,
    amount               INTEGER NOT NULL,
    currency             TEXT NOT NULL,
    failure_reason       TEXT,
    occurred_at          TEXT NOT NULL,
    created_at           TEXT NOT NULL,
    PRIMARY KEY (provider, provider_event_id)
  );

  -- Our real-time authorization answers. request_id is the upstream event id we echoed back.
  CREATE TABLE auth_decisions (
    provider             TEXT NOT NULL,
    request_id           TEXT NOT NULL,
    card_id              TEXT,
    card_transaction_id  TEXT,
    approved             INTEGER NOT NULL,
    reason               TEXT NOT NULL,
    amount               INTEGER NOT NULL,
    currency             TEXT,
    held_amount          INTEGER NOT NULL DEFAULT 0,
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
  `,
];

export type Db = DatabaseSync;

export function openDatabase(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  for (let v = current; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

/** Runs fn inside BEGIN IMMEDIATE / COMMIT. fn must be synchronous. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
