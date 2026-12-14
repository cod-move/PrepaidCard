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
  // v2: end-user login for the web app
  `
  ALTER TABLE users ADD COLUMN password_hash TEXT;

  CREATE TABLE sessions (
    token_hash  TEXT PRIMARY KEY,           -- sha256 of the cookie value; the raw token is never stored
    user_id     TEXT NOT NULL REFERENCES users(id),
    expires_at  TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);
  `,
  // v3: email verification, password reset, step-up 2FA, admin, card products & fees
  `
  ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';   -- user | admin
  ALTER TABLE users ADD COLUMN email_verified_at TEXT;
  ALTER TABLE users ADD COLUMN disabled_at TEXT;
  ALTER TABLE users ADD COLUMN totp_secret TEXT;          -- AES-GCM encrypted (see SecretBox)
  ALTER TABLE users ADD COLUMN totp_pending_secret TEXT;  -- encrypted, during enrollment
  ALTER TABLE users ADD COLUMN totp_last_step INTEGER;    -- replay protection
  ALTER TABLE sessions ADD COLUMN elevated_until TEXT;    -- step-up (2FA) window

  -- One-time secrets: email links (verify/reset) and numeric OTP codes. Only hashes are stored.
  CREATE TABLE auth_tokens (
    id          TEXT PRIMARY KEY,
    token_hash  TEXT NOT NULL UNIQUE,
    user_id     TEXT NOT NULL REFERENCES users(id),
    purpose     TEXT NOT NULL,       -- verify_email | reset_password | step_up
    expires_at  TEXT NOT NULL,
    used_at     TEXT,
    attempts    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX idx_auth_tokens_user ON auth_tokens(user_id, purpose);

  CREATE TABLE email_outbox (
    id          TEXT PRIMARY KEY,
    user_id     TEXT,
    to_email    TEXT NOT NULL,
    purpose     TEXT NOT NULL,
    subject     TEXT NOT NULL,
    body_text   TEXT,                -- kept only when no real transport is configured (dev)
    status      TEXT NOT NULL,       -- LOGGED | SENT | FAILED
    error       TEXT,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX idx_outbox_to ON email_outbox(to_email, created_at);

  -- Card products: a BIN (optional) + name. Fees attach via fee_rules.product_id.
  CREATE TABLE card_products (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT,
    bin         TEXT,
    enabled     INTEGER NOT NULL DEFAULT 1,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  ALTER TABLE cards ADD COLUMN product_id TEXT REFERENCES card_products(id);
  ALTER TABLE cards ADD COLUMN issue_fee INTEGER NOT NULL DEFAULT 0;

  -- Fee rules. Most specific match wins: user > product > currency > global.
  --   ISSUE:   fixed_amount (minor units of \`currency\`) per card product
  --   DEPOSIT: rate_bps of the amount + fixed_amount
  --   FX:      rate_bps of the billing amount, keyed by merchant (transaction) currency
  CREATE TABLE fee_rules (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,
    product_id    TEXT REFERENCES card_products(id),
    currency      TEXT,
    user_id       TEXT REFERENCES users(id),
    fixed_amount  INTEGER NOT NULL DEFAULT 0 CHECK (fixed_amount >= 0),
    rate_bps      INTEGER NOT NULL DEFAULT 0 CHECK (rate_bps >= 0 AND rate_bps <= 10000),
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE UNIQUE INDEX ux_fee_rules ON fee_rules(kind, IFNULL(product_id, ''), IFNULL(currency, ''), IFNULL(user_id, ''));

  ALTER TABLE card_transactions ADD COLUMN merchant_currency TEXT;
  ALTER TABLE card_transactions ADD COLUMN fx_fee_bps INTEGER;          -- locked at first sight of the payment
  ALTER TABLE card_transactions ADD COLUMN fee_amount INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE card_transactions ADD COLUMN resolved_at TEXT;
  ALTER TABLE card_transactions ADD COLUMN resolved_by TEXT;

  ALTER TABLE ledger_entries ADD COLUMN note TEXT;

  CREATE TABLE admin_audit (
    id           TEXT PRIMARY KEY,
    admin_id     TEXT NOT NULL,
    action       TEXT NOT NULL,
    target_type  TEXT,
    target_id    TEXT,
    detail_json  TEXT,
    ip           TEXT,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX idx_audit_created ON admin_audit(created_at);
  `,
  `
  -- Runtime settings editable in the admin console (SMTP, card limits, payment gateways).
  -- Secrets inside value_json are sealed with SecretBox.
  CREATE TABLE settings (
    key         TEXT PRIMARY KEY,
    value_json  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    updated_by  TEXT
  );

  -- Per-user override of the max number of live (non-terminal) cards. NULL = platform default.
  ALTER TABLE users ADD COLUMN max_cards INTEGER;

  -- Wallet top-ups through a payment gateway (e.g. BEpusdt). Credited once, on a verified PAID callback.
  CREATE TABLE deposit_orders (
    id                 TEXT PRIMARY KEY,
    user_id            TEXT NOT NULL REFERENCES users(id),
    gateway            TEXT NOT NULL,
    currency           TEXT NOT NULL,
    amount             INTEGER NOT NULL CHECK (amount > 0),   -- minor units, credited to the wallet (before deposit fee)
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
    updated_at         TEXT NOT NULL
  );
  CREATE INDEX idx_deposit_orders_user ON deposit_orders(user_id, created_at);
  CREATE INDEX idx_deposit_orders_status ON deposit_orders(status, created_at);
  CREATE UNIQUE INDEX ux_deposit_orders_trade ON deposit_orders(gateway, provider_trade_id) WHERE provider_trade_id IS NOT NULL;
  `,
  // v5: non-personalized by default; real-name upgrade of DELEGATE cardholders
  `
  ALTER TABLE cardholders ADD COLUMN upgrade_requested_at TEXT;
  `,
  // v6: platform-level real-name verification (KYC). Identity and document images are sealed
  // (AES-256-GCM, SecretBox); approved identity is pushed to every upstream cardholder.
  `
  CREATE TABLE kyc_submissions (
    id              TEXT PRIMARY KEY,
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
  CREATE INDEX idx_kyc_user ON kyc_submissions(user_id, created_at);
  CREATE INDEX idx_kyc_status ON kyc_submissions(status, created_at);

  CREATE TABLE kyc_documents (
    id             TEXT PRIMARY KEY,
    submission_id  TEXT NOT NULL REFERENCES kyc_submissions(id),
    kind           TEXT NOT NULL,          -- ID_FRONT | ID_BACK | SELFIE | PROOF_OF_ADDRESS
    mime           TEXT NOT NULL,
    size           INTEGER NOT NULL,
    sha256         TEXT NOT NULL,
    data_sealed    BLOB NOT NULL,
    created_at     TEXT NOT NULL
  );
  CREATE INDEX idx_kyc_docs ON kyc_documents(submission_id);

  ALTER TABLE cardholders ADD COLUMN sync_error TEXT;    -- last failure pushing platform KYC upstream
  `,
  // v7: issuing channels managed from the admin console; card products bound to a channel
  `
  CREATE TABLE channels (
    name           TEXT PRIMARY KEY,        -- used as cards.provider / cardholders.provider and in webhook URLs
    type           TEXT NOT NULL,           -- airwallex | mock
    display_name   TEXT NOT NULL,
    config_sealed  TEXT NOT NULL,           -- adapter options as JSON, sealed (holds API keys)
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  -- Enabled flag and display name for every channel, including ones configured by environment variables.
  CREATE TABLE channel_state (
    name          TEXT PRIMARY KEY,
    enabled       INTEGER NOT NULL DEFAULT 1,
    display_name  TEXT,
    sort_order    INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL
  );
  ALTER TABLE card_products ADD COLUMN provider TEXT;   -- channel; NULL = the default channel
  `,
  // v8: single-use cards per channel / product; card amount limits per product (regular vs single-use)
  `
  ALTER TABLE channel_state ADD COLUMN single_use INTEGER;           -- NULL = whatever the adapter supports
  ALTER TABLE card_products ADD COLUMN card_types TEXT NOT NULL DEFAULT 'ALL';  -- ALL | REGULAR | SINGLE_USE
  ALTER TABLE card_products ADD COLUMN limits_json TEXT;             -- {regular?,singleUse?}: {min,max}; missing = platform default
  `,
  // v9: card-count limits per card type; single-use flag on cards for counting
  `
  ALTER TABLE users ADD COLUMN max_single_use_cards INTEGER;         -- NULL = platform default
  ALTER TABLE cards ADD COLUMN single_use INTEGER NOT NULL DEFAULT 0;
  UPDATE cards SET single_use = 1 WHERE json_extract(controls_json, '$.singleUse') = 1;
  `,
  // v10: deposit orders are placed by the amount to credit; the fee is fixed when the order is placed
  `
  ALTER TABLE deposit_orders ADD COLUMN fee INTEGER;                -- NULL = legacy order: fee computed when credited
  `,
  // v11: products that only users with approved real-name verification may open
  `
  ALTER TABLE card_products ADD COLUMN require_kyc INTEGER NOT NULL DEFAULT 0;
  `,
  // v12: admins can delete cards that failed to issue. Soft delete: the row stays for the ledger
  // entries that reference it (issue fee and its refund, reserve and its release), hidden everywhere else.
  `
  ALTER TABLE cards ADD COLUMN deleted_at TEXT;
  `,
  // v13: second password (二次密码) for step-up verification, separate from the login password
  `
  ALTER TABLE users ADD COLUMN security_password_hash TEXT;
  `,
  // v14: card-issue coupons (promo codes), referrer (上级) binding through a coupon, and one-level
  // commission: a share of every fee a referred user pays goes to their referrer's wallet.
  `
  CREATE TABLE coupons (
    id               TEXT PRIMARY KEY,
    code             TEXT NOT NULL UNIQUE,   -- upper case
    name             TEXT NOT NULL,
    discount_type    TEXT NOT NULL,          -- FREE | FIXED | PERCENT (of the issue fee)
    amount           INTEGER NOT NULL DEFAULT 0,  -- FIXED: minor units of \`currency\`
    percent_bps      INTEGER NOT NULL DEFAULT 0,  -- PERCENT: 10000 = 100%
    currency         TEXT,                   -- FIXED: required; otherwise an optional restriction
    product_id       TEXT,                   -- only this card product (NULL = any)
    max_uses         INTEGER NOT NULL DEFAULT 0,  -- all users together; 0 = unlimited
    per_user_limit   INTEGER NOT NULL DEFAULT 1,  -- 0 = unlimited
    starts_at        TEXT,
    expires_at       TEXT,
    enabled          INTEGER NOT NULL DEFAULT 1,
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
    fee_before   INTEGER NOT NULL,
    discount     INTEGER NOT NULL,
    released_at  TEXT,                       -- the card failed to issue: the use no longer counts
    created_at   TEXT NOT NULL
  );
  CREATE INDEX idx_redemptions_coupon ON coupon_redemptions(coupon_id, user_id);
  ALTER TABLE cards ADD COLUMN coupon_id TEXT;
  ALTER TABLE users ADD COLUMN referrer_id TEXT;
  ALTER TABLE users ADD COLUMN referred_at TEXT;
  ALTER TABLE users ADD COLUMN referred_coupon_id TEXT;
  ALTER TABLE users ADD COLUMN commission_bps INTEGER;   -- this user's share of their referrals' fees
  CREATE INDEX idx_users_referrer ON users(referrer_id);
  CREATE TABLE commissions (
    id            TEXT PRIMARY KEY,
    referrer_id   TEXT NOT NULL,
    user_id       TEXT NOT NULL,             -- the referred user who paid (or got back) the fee
    currency      TEXT NOT NULL,
    kind          TEXT NOT NULL,             -- issue | deposit | fx
    fee_entry_id  TEXT NOT NULL UNIQUE,      -- the FEE / FEE_REFUND ledger entry
    fee_amount    INTEGER NOT NULL,          -- > 0 fee paid, < 0 fee refunded
    rate_bps      INTEGER NOT NULL,
    amount        INTEGER NOT NULL,          -- > 0 commission, < 0 clawed back
    card_id       TEXT,
    created_at    TEXT NOT NULL
  );
  CREATE INDEX idx_commissions_referrer ON commissions(referrer_id, created_at);
  CREATE INDEX idx_commissions_user ON commissions(user_id, card_id);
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
