// Internal per-user ledger. Upstream (e.g. Airwallex) holds one pooled balance for the whole
// platform; this is what keeps tenant money separate.
//   PREFUNDED cards: money moves available → reserved at issue, back (or to spend) at settlement.
//   WALLET cards:    authorizations move available → held; clearing consumes the hold.

import { randomUUID } from 'node:crypto';
import { assertMinorAmount } from '../domain/money.ts';
import { nowIso, transaction, type Db } from '../db/database.ts';
import { AppError } from '../errors.ts';

export type LedgerEntryType =
  | 'DEPOSIT'
  | 'CARD_RESERVE' // PREFUNDED: fund a card
  | 'CARD_RELEASE' // PREFUNDED: unspent funds back
  | 'CARD_SPEND' //   PREFUNDED: spent funds leave the reservation
  | 'AUTH_HOLD' //    WALLET: authorization approved
  | 'AUTH_RELEASE' // WALLET: reversal / expiry / decline after approval
  | 'CAPTURE' //      WALLET: clearing (consumes hold, debits any excess)
  | 'REFUND'; //      WALLET: merchant credit / clearing reversal

export interface Balance {
  currency: string;
  available: number;
  reserved: number;
  held: number;
}

interface WalletRow {
  currency: string;
  available: number;
  reserved: number;
  held: number;
}

export interface LedgerMutation {
  userId: string;
  currency: string;
  type: LedgerEntryType;
  availableDelta: number;
  reservedDelta?: number;
  heldDelta?: number;
  cardId?: string;
  reference?: string;
  /** Allow `available` to go negative (network-forced debits only). */
  allowOverdraft?: boolean;
}

const toBalance = (currency: string, r?: WalletRow): Balance => ({
  currency,
  available: Number(r?.available ?? 0),
  reserved: Number(r?.reserved ?? 0),
  held: Number(r?.held ?? 0),
});

export class WalletService {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  balances(userId: string): Balance[] {
    const rows = this.db
      .prepare('SELECT currency, available, reserved, held FROM wallets WHERE user_id = ? ORDER BY currency')
      .all(userId) as unknown as WalletRow[];
    return rows.map((r) => toBalance(r.currency, r));
  }

  balance(userId: string, currency: string): Balance {
    const row = this.db
      .prepare('SELECT currency, available, reserved, held FROM wallets WHERE user_id = ? AND currency = ?')
      .get(userId, currency) as WalletRow | undefined;
    return toBalance(currency, row);
  }

  /**
   * Credit a user's wallet. `reference` makes it idempotent (e.g. the payment/top-up id):
   * the same reference twice credits once.
   */
  deposit(userId: string, currency: string, amount: number, reference: string): Balance {
    assertMinorAmount(amount);
    if (amount === 0) throw new AppError(400, 'invalid_amount', 'amount must be > 0');
    return transaction(this.db, () => {
      if (!this.hasReference(reference)) {
        this.apply({ userId, currency, type: 'DEPOSIT', availableDelta: amount, reference });
      }
      return this.balance(userId, currency);
    });
  }

  hasReference(reference: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM ledger_entries WHERE reference = ?').get(reference));
  }

  /**
   * Low-level mutation. MUST be called inside a transaction. Throws AppError(402) when funds are
   * insufficient (unless allowOverdraft). Zero-delta mutations are skipped.
   */
  apply(e: LedgerMutation): void {
    const reservedDelta = e.reservedDelta ?? 0;
    const heldDelta = e.heldDelta ?? 0;
    if (e.availableDelta === 0 && reservedDelta === 0 && heldDelta === 0) return;

    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO wallets (user_id, currency, available, reserved, held, updated_at) VALUES (?, ?, 0, 0, 0, ?)
         ON CONFLICT (user_id, currency) DO NOTHING`,
      )
      .run(e.userId, e.currency, now);
    const current = this.balance(e.userId, e.currency);
    if (e.availableDelta < 0 && current.available + e.availableDelta < 0 && !e.allowOverdraft) {
      throw new AppError(402, 'insufficient_funds', `Insufficient ${e.currency} balance`);
    }
    if (current.reserved + reservedDelta < 0 || current.held + heldDelta < 0) {
      throw new Error(`Ledger invariant violated for ${e.userId}/${e.currency}: reserved/held would go negative`);
    }
    this.db
      .prepare('UPDATE wallets SET available = available + ?, reserved = reserved + ?, held = held + ?, updated_at = ? WHERE user_id = ? AND currency = ?')
      .run(e.availableDelta, reservedDelta, heldDelta, now, e.userId, e.currency);
    this.db
      .prepare(
        `INSERT INTO ledger_entries (id, user_id, currency, type, available_delta, reserved_delta, held_delta, card_id, reference, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), e.userId, e.currency, e.type, e.availableDelta, reservedDelta, heldDelta, e.cardId ?? null, e.reference ?? null, now);
  }
}
