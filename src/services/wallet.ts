// Internal per-user ledger. Upstream (e.g. Airwallex) holds one pooled balance for the whole
// platform; this is what keeps tenant money separate.
//   PREFUNDED cards: money moves available → reserved at issue, back (or to spend) at settlement.
//   WALLET cards:    authorizations move available → held; clearing consumes the hold.

import { randomUUID } from 'node:crypto';
import { assertMinorAmount } from '../domain/money.ts';
import { nowIso, transaction, type Db } from '../db/database.ts';
import { AppError } from '../errors.ts';
import type { FeeService } from './fees.ts';

export type LedgerEntryType =
  | 'DEPOSIT'
  | 'CARD_RESERVE' // PREFUNDED: fund a card
  | 'CARD_RELEASE' // PREFUNDED: unspent funds back
  | 'CARD_SPEND' //   PREFUNDED: spent funds leave the reservation
  | 'AUTH_HOLD' //    WALLET: authorization approved
  | 'AUTH_RELEASE' // WALLET: reversal / expiry / decline after approval
  | 'CAPTURE' //      WALLET: clearing (consumes hold, debits any excess)
  | 'REFUND' //       WALLET: merchant credit / clearing reversal
  | 'FEE' //          platform fee (note = issue | deposit | fx)
  | 'FEE_REFUND' //   fee returned (e.g. card issuing failed)
  | 'ADJUSTMENT' //   manual admin correction (note = reason)
  | 'COMMISSION'; //  referrer's share of a referred user's fee (< 0 when that fee was refunded)

/** A FEE or FEE_REFUND entry just written (inside the caller's transaction). */
export interface FeeEntry extends LedgerMutation {
  entryId: string;
}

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
  note?: string;
}

export interface DepositResult extends Balance {
  /** Gross amount received. */
  amount: number;
  fee: number;
  /** amount - fee: what landed in `available`. */
  credited: number;
}

const toBalance = (currency: string, r?: WalletRow): Balance => ({
  currency,
  available: Number(r?.available ?? 0),
  reserved: Number(r?.reserved ?? 0),
  held: Number(r?.held ?? 0),
});

export class WalletService {
  private readonly db: Db;
  private readonly fees: FeeService | undefined;
  /** Called after every FEE / FEE_REFUND entry, in the same transaction (referral commission). */
  feeListener?: (entry: FeeEntry) => Promise<void>;

  constructor(db: Db, fees?: FeeService) {
    this.db = db;
    this.fees = fees;
  }

  async balances(userId: string): Promise<Balance[]> {
    const rows = await this.db
      .prepare('SELECT currency, available, reserved, held FROM wallets WHERE user_id = ? ORDER BY currency')
      .all(userId) as unknown as WalletRow[];
    return rows.map((r) => toBalance(r.currency, r));
  }

  async balance(userId: string, currency: string): Promise<Balance> {
    const row = await this.db
      .prepare('SELECT currency, available, reserved, held FROM wallets WHERE user_id = ? AND currency = ?')
      .get(userId, currency) as WalletRow | undefined;
    return toBalance(currency, row);
  }

  /**
   * Credit a user's wallet. `reference` makes it idempotent (e.g. the payment/top-up id):
   * the same reference twice credits once.
   */
  deposit(userId: string, currency: string, amount: number, reference: string): Promise<DepositResult> {
    return transaction(this.db, () => this.depositInTransaction(userId, currency, amount, reference));
  }

  /** Same as deposit(), for callers that already hold a transaction (e.g. a payment-gateway callback). */
  async depositInTransaction(userId: string, currency: string, amount: number, reference: string, fixedFee?: number): Promise<DepositResult> {
    assertMinorAmount(amount);
    if (amount === 0) throw new AppError(400, 'invalid_amount', 'amount must be > 0');
    const cur = currency.toUpperCase();
    {
      const prior = await this.db
        .prepare(`SELECT available_delta FROM ledger_entries WHERE reference = ?`)
        .get(`fee:${reference}`) as { available_delta: number } | undefined;
      if (await this.hasReference(reference)) {
        const fee = prior ? -Number(prior.available_delta) : 0;
        return { ...await this.balance(userId, cur), amount, fee, credited: amount - fee };
      }
      // An order that fixed its fee when placed (deposit orders) is charged exactly that.
      const fee = fixedFee !== undefined ? Math.min(fixedFee, amount) : ((await this.fees?.depositFee(userId, cur, amount))?.fee ?? 0);
      await this.apply({ userId, currency: cur, type: 'DEPOSIT', availableDelta: amount, reference });
      if (fee > 0) await this.apply({ userId, currency: cur, type: 'FEE', availableDelta: -fee, reference: `fee:${reference}`, note: 'deposit' });
      return { ...await this.balance(userId, cur), amount, fee, credited: amount - fee };
    }
  }

  /** Recent journal entries for a user (admin view). */
  entries(userId: string, limit = 50) {
    return this.db
      .prepare(
        `SELECT id, currency, type, available_delta AS "availableDelta", reserved_delta AS "reservedDelta", held_delta AS "heldDelta",
                card_id AS "cardId", reference, note, created_at AS "createdAt"
         FROM ledger_entries WHERE user_id = ? ORDER BY created_at DESC, seq DESC LIMIT ?`,
      )
      .all(userId, limit);
  }

  /** Fee revenue per currency and fee kind (FEE minus FEE_REFUND). */
  async feeRevenue(): Promise<Array<{ currency: string; kind: string; amount: number }>> {
    const rows = await this.db
      .prepare(
        `SELECT currency, COALESCE(note, 'other') AS kind, -SUM(available_delta + reserved_delta + held_delta) AS amount
         FROM ledger_entries WHERE type IN ('FEE', 'FEE_REFUND') GROUP BY currency, kind ORDER BY currency, kind`,
      )
      .all() as Array<{ currency: string; kind: string; amount: number }>;
    return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
  }

  /** Platform-wide totals per currency. */
  async totals(): Promise<Array<{ currency: string; available: number; reserved: number; held: number; users: number }>> {
    return (
      await this.db
        .prepare('SELECT currency, SUM(available) AS available, SUM(reserved) AS reserved, SUM(held) AS held, COUNT(*) AS users FROM wallets GROUP BY currency ORDER BY currency')
        .all() as Array<Record<string, number | string>>
    ).map((r) => ({ currency: String(r.currency), available: Number(r.available), reserved: Number(r.reserved), held: Number(r.held), users: Number(r.users) }));
  }

  async hasReference(reference: string): Promise<boolean> {
    return Boolean(await this.db.prepare('SELECT 1 FROM ledger_entries WHERE reference = ?').get(reference));
  }

  /**
   * Low-level mutation; callers group several in one transaction. Throws AppError(402) when funds are
   * insufficient (unless allowOverdraft). Zero-delta mutations are skipped.
   */
  apply(e: LedgerMutation): Promise<void> {
    // Joins the caller's transaction; on its own it still runs as one, so the balance check and the
    // writes cannot interleave with another request.
    return this.db.transaction(() => this.applyNow(e));
  }

  private async applyNow(e: LedgerMutation): Promise<void> {
    const reservedDelta = e.reservedDelta ?? 0;
    const heldDelta = e.heldDelta ?? 0;
    if (e.availableDelta === 0 && reservedDelta === 0 && heldDelta === 0) return;

    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO wallets (user_id, currency, available, reserved, held, updated_at) VALUES (?, ?, 0, 0, 0, ?)
         ON CONFLICT (user_id, currency) DO NOTHING`,
      )
      .run(e.userId, e.currency, now);
    const current = await this.balance(e.userId, e.currency);
    if (e.availableDelta < 0 && current.available + e.availableDelta < 0 && !e.allowOverdraft) {
      throw new AppError(402, 'insufficient_funds', `Insufficient ${e.currency} balance`);
    }
    if (current.reserved + reservedDelta < 0 || current.held + heldDelta < 0) {
      throw new Error(`Ledger invariant violated for ${e.userId}/${e.currency}: reserved/held would go negative`);
    }
    await this.db
      .prepare('UPDATE wallets SET available = available + ?, reserved = reserved + ?, held = held + ?, updated_at = ? WHERE user_id = ? AND currency = ?')
      .run(e.availableDelta, reservedDelta, heldDelta, now, e.userId, e.currency);
    const entryId = randomUUID();
    await this.db
      .prepare(
        `INSERT INTO ledger_entries (id, user_id, currency, type, available_delta, reserved_delta, held_delta, card_id, reference, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(entryId, e.userId, e.currency, e.type, e.availableDelta, reservedDelta, heldDelta, e.cardId ?? null, e.reference ?? null, e.note ?? null, now);
    if ((e.type === 'FEE' || e.type === 'FEE_REFUND') && this.feeListener) await this.feeListener({ ...e, reservedDelta, heldDelta, entryId });
  }

  /** Commission paid out per currency (COMMISSION entries, net of claw-backs). */
  async commissionTotals(): Promise<Array<{ currency: string; amount: number }>> {
    return (await this.db
      .prepare(`SELECT currency, SUM(available_delta) AS amount FROM ledger_entries WHERE type = 'COMMISSION' GROUP BY currency ORDER BY currency`)
      .all() as Array<{ currency: string; amount: number }>).map((r) => ({ currency: r.currency, amount: Number(r.amount) }));
  }
}
