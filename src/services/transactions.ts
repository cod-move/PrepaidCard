// Real-time authorization + transaction event ledger.
//
// authorize():  called synchronously by the upstream (≤ 2.5s budget for Airwallex). Everything runs in
//               one synchronous SQLite transaction — no awaits, no network — so it is fast and atomic.
// applyEvent(): applies a network event (webhook or polling) exactly once per event id. Events are the
//               source of truth: they reconcile holds from authorize(), and also handle payments that
//               never reached us (upstream default action, timeouts, offline clearings).
//
// Holds only move money for WALLET cards. PREFUNDED cards are recorded for history; their money is
// settled from upstream's remaining limit when the card closes (see CardService).

import { randomUUID } from 'node:crypto';
import type { Merchant, TransactionEvent } from '../domain/types.ts';
import { nowIso, transaction, type Db } from '../db/database.ts';
import { AppError, notFound } from '../errors.ts';
import type { AuthorizationDecision, AuthorizationRequest } from '../providers/types.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { Card, CardService } from './cards.ts';
import { bpsFee, type FeeService } from './fees.ts';
import type { WalletService } from './wallet.ts';

export type TransactionStatus = 'PENDING' | 'CLEARED' | 'REVERSED' | 'EXPIRED' | 'DECLINED' | 'REFUNDED';

export interface CardTransaction {
  id: string;
  cardId: string;
  userId: string;
  provider: string;
  providerTransactionId: string;
  currency: string;
  status: TransactionStatus;
  heldAmount: number;
  authorizedAmount: number;
  capturedAmount: number;
  refundedAmount: number;
  merchant: Merchant;
  /** Set when the merchant charged in another currency than the card's. */
  merchantCurrency: string | null;
  /** FX fee rate locked when the payment was first seen. */
  fxFeeBps: number | null;
  /** Platform fees booked on this payment (FX). */
  feeAmount: number;
  needsReview: boolean;
  reviewNote: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface TxRow {
  id: string;
  card_id: string;
  user_id: string;
  provider: string;
  provider_transaction_id: string;
  currency: string;
  status: TransactionStatus;
  held_amount: number;
  authorized_amount: number;
  captured_amount: number;
  refunded_amount: number;
  merchant_name: string | null;
  merchant_mcc: string | null;
  merchant_country: string | null;
  needs_review: number;
  review_note: string | null;
  merchant_currency: string | null;
  fx_fee_bps: number | null;
  fee_amount: number;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DecisionRow {
  approved: number;
  reason: string;
  held_amount: number;
  card_transaction_id: string | null;
}

const toTx = (r: TxRow): CardTransaction => ({
  id: r.id,
  cardId: r.card_id,
  userId: r.user_id,
  provider: r.provider,
  providerTransactionId: r.provider_transaction_id,
  currency: r.currency,
  status: r.status,
  heldAmount: Number(r.held_amount),
  authorizedAmount: Number(r.authorized_amount),
  capturedAmount: Number(r.captured_amount),
  refundedAmount: Number(r.refunded_amount),
  merchant: { name: r.merchant_name ?? undefined, categoryCode: r.merchant_mcc ?? undefined, country: r.merchant_country ?? undefined },
  merchantCurrency: r.merchant_currency,
  fxFeeBps: r.fx_fee_bps === null ? null : Number(r.fx_fee_bps),
  feeAmount: Number(r.fee_amount ?? 0),
  needsReview: Boolean(r.needs_review),
  reviewNote: r.review_note,
  resolvedAt: r.resolved_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Categories where a CLEARING moves money *to* the cardholder. */
const CREDIT_CATEGORIES = new Set(['MERCHANT_CREDIT', 'ORIGINAL_CREDIT', 'DISPUTE_CREDIT']);

export interface ApplyResult {
  applied: boolean;
  transaction?: CardTransaction;
}

export interface TransactionServiceOptions {
  logger?: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
  fees?: FeeService;
}

export class TransactionService {
  private readonly db: Db;
  private readonly providers: ProviderRegistry;
  private readonly cards: CardService;
  private readonly wallet: WalletService;
  private readonly log: NonNullable<TransactionServiceOptions['logger']>;
  private readonly fees: FeeService | undefined;

  constructor(db: Db, providers: ProviderRegistry, cards: CardService, wallet: WalletService, opts: TransactionServiceOptions = {}) {
    this.db = db;
    this.providers = providers;
    this.cards = cards;
    this.wallet = wallet;
    this.log = opts.logger ?? { warn: () => {}, error: () => {} };
    this.fees = opts.fees;
  }

  private async fxBps(card: Card, merchantCurrency: string | undefined): Promise<number | null> {
    return await this.fees?.fxRateBps(card.userId, card.productId, card.currency, merchantCurrency) ?? null;
  }

  /** Admin listing. */
  async list(filter: { review?: boolean; userId?: string; limit?: number; offset?: number } = {}): Promise<{ items: Array<CardTransaction & { userEmail: string }>; total: number }> {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.review) where.push('t.needs_review = 1');
    if (filter.userId) { where.push('t.user_id = ?'); args.push(filter.userId); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((await this.db.prepare(`SELECT COUNT(*) AS n FROM card_transactions t ${w}`).get(...args) as { n: number }).n);
    const rows = await this.db
      .prepare(`SELECT t.*, u.email AS user_email FROM card_transactions t JOIN users u ON u.id = t.user_id ${w} ORDER BY t.updated_at DESC LIMIT ? OFFSET ?`)
      .all(...args, filter.limit ?? 50, filter.offset ?? 0) as unknown as Array<TxRow & { user_email: string }>;
    return { items: rows.map((r) => ({ ...toTx(r), userEmail: r.user_email })), total };
  }

  /** Admin closes a review item. */
  async resolveReview(id: string, adminId: string, note: string): Promise<CardTransaction> {
    await this.get(id);
    await this.db
      .prepare(
        `UPDATE card_transactions SET needs_review = 0, resolved_at = ?, resolved_by = ?,
         review_note = COALESCE(review_note || '; ', '') || ?, updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(), adminId, `resolved: ${note}`, nowIso(), id);
    return this.get(id);
  }

  // ======================= queries =======================

  async get(id: string): Promise<CardTransaction> {
    const row = await this.db.prepare('SELECT * FROM card_transactions WHERE id = ?').get(id) as TxRow | undefined;
    if (!row) throw notFound('Transaction');
    return toTx(row);
  }

  async listByCard(cardId: string, limit = 100): Promise<CardTransaction[]> {
    return (await this.db.prepare('SELECT * FROM card_transactions WHERE card_id = ? ORDER BY created_at DESC LIMIT ?').all(cardId, limit) as unknown as TxRow[]).map(toTx);
  }

  async listByUser(userId: string, limit = 100): Promise<CardTransaction[]> {
    return (await this.db.prepare('SELECT * FROM card_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit) as unknown as TxRow[]).map(toTx);
  }

  async listNeedingReview(limit = 100): Promise<CardTransaction[]> {
    return (await this.db.prepare('SELECT * FROM card_transactions WHERE needs_review = 1 ORDER BY updated_at DESC LIMIT ?').all(limit) as unknown as TxRow[]).map(toTx);
  }

  // ======================= real-time authorization =======================

  /**
   * Decide on an authorization request. Never throws for business reasons — every outcome is a
   * decision. Idempotent per (provider, requestId): a redelivered request gets the same answer.
   */
  authorize(provider: string, req: AuthorizationRequest): Promise<AuthorizationDecision> {
    return transaction(this.db, async () => {
      const prior = await this.db
        .prepare('SELECT approved, reason, held_amount, card_transaction_id FROM auth_decisions WHERE provider = ? AND request_id = ?')
        .get(provider, req.requestId) as DecisionRow | undefined;
      if (prior) return { approved: Boolean(prior.approved), reason: prior.reason };

      const card = await this.cards.findByProviderId(provider, req.providerCardId);
      const decide = async (approved: boolean, reason: string, extra: { amount?: number; currency?: string; held?: number; txId?: string } = {}) => {
        await this.db
          .prepare(
            `INSERT INTO auth_decisions (provider, request_id, card_id, card_transaction_id, approved, reason, amount, currency, held_amount, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(provider, req.requestId, card?.id ?? null, extra.txId ?? null, approved ? 1 : 0, reason, extra.amount ?? 0, extra.currency ?? null, extra.held ?? 0, nowIso());
        return { approved, reason };
      };

      if (!card) return decide(false, 'card_not_found');
      if (card.status !== 'ACTIVE') return decide(false, 'card_not_active');

      const amount = this.amountInCardCurrency(card, req);
      if (amount === undefined) return decide(false, 'currency_not_supported');

      const rule = await this.checkControls(card, req, amount);
      if (rule) return decide(false, rule, { amount, currency: card.currency });

      const fxBpsNow = await this.fxBps(card, req.transactionCurrency);
      const txId = await this.upsertTransaction(card, provider, req.providerTransactionId ?? req.requestId, req.merchant, {
        merchantCurrency: req.transactionCurrency,
        fxBps: fxBpsNow,
      });
      // FX fee is held together with the amount so clearing never overdraws the wallet.
      const toHold = amount + bpsFee(amount, (await this.get(txId)).fxFeeBps);

      let held = 0;
      if (card.fundingMode === 'WALLET' && amount > 0) {
        try {
          await this.wallet.apply({
            userId: card.userId,
            currency: card.currency,
            type: 'AUTH_HOLD',
            availableDelta: -toHold,
            heldDelta: toHold,
            cardId: card.id,
            reference: `${provider}:auth:${req.requestId}`,
          });
          held = toHold;
        } catch (err) {
          if (err instanceof AppError && err.code === 'insufficient_funds') {
            await this.setStatusIfIdle(txId, 'DECLINED');
            return decide(false, 'insufficient_funds', { amount, currency: card.currency, txId });
          }
          throw err;
        }
      }
      await this.db
        .prepare('UPDATE card_transactions SET held_amount = held_amount + ?, authorized_amount = authorized_amount + ?, updated_at = ? WHERE id = ?')
        .run(held, amount, nowIso(), txId);
      return decide(true, 'approved', { amount, currency: card.currency, held, txId });
    });
  }

  /** Platform-side controls on top of upstream ones. Returns a decline reason or undefined. */
  private async checkControls(card: Card, req: AuthorizationRequest, amount: number): Promise<string | undefined> {
    const c = card.controls;
    const perTx = c.limits.find((l) => l.interval === 'PER_TRANSACTION');
    if (perTx && amount > perTx.amount) return 'per_transaction_limit_exceeded';
    const mcc = req.merchant?.categoryCode;
    if (c.allowedMerchantCategories?.length && (!mcc || !c.allowedMerchantCategories.includes(mcc))) return 'merchant_category_not_allowed';
    const country = req.merchant?.country?.slice(-2).toUpperCase();
    if (c.allowedMerchantCountries?.length && (!country || !c.allowedMerchantCountries.includes(country))) return 'merchant_country_not_allowed';
    if (c.singleUse && card.fundingMode === 'WALLET') {
      const used = await this.db.prepare(`SELECT 1 FROM auth_decisions WHERE card_id = ? AND approved = 1 LIMIT 1`).get(card.id);
      if (used) return 'single_use_card_already_used';
    }
    return undefined;
  }

  private amountInCardCurrency(card: Card, req: AuthorizationRequest): number | undefined {
    const billed = req.amounts.find((a) => a.currency === card.currency);
    if (billed) return billed.amount;
    if (req.transactionCurrency === card.currency) return req.transactionAmount;
    return undefined;
  }

  // ======================= event application =======================

  /**
   * Apply one network event. Idempotent per (provider, providerEventId).
   * Returns applied=false when the event was already applied or the card is unknown.
   */
  applyEvent(provider: string, ev: TransactionEvent): Promise<ApplyResult> {
    return transaction(this.db, async () => {
      if (await this.db.prepare('SELECT 1 FROM transaction_events WHERE provider = ? AND provider_event_id = ?').get(provider, ev.providerEventId)) {
        return { applied: false };
      }
      const card = await this.cards.findByProviderId(provider, ev.providerCardId);
      if (!card) {
        this.log.warn({ provider, providerCardId: ev.providerCardId, eventId: ev.providerEventId }, 'transaction event for unknown card');
        return { applied: false };
      }

      const txId = await this.upsertTransaction(card, provider, ev.providerTransactionId, ev.merchant, {
        merchantCurrency: ev.transactionCurrency,
        fxBps: await this.fxBps(card, ev.transactionCurrency),
      });
      const bps = (await this.get(txId)).fxFeeBps;
      const withFx = (a: number) => a + bpsFee(a, bps);
      await this.db
        .prepare(
          `INSERT INTO transaction_events (provider, provider_event_id, card_transaction_id, type, subtype, result, category, amount, currency, failure_reason, occurred_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(provider, ev.providerEventId, txId, ev.type, ev.subtype, ev.result, ev.category ?? null, ev.amount, ev.currency, ev.failureReason ?? null, ev.occurredAt, nowIso());

      if (ev.currency !== card.currency) {
        await this.flag(txId, `event ${ev.providerEventId} billed in ${ev.currency}, card currency is ${card.currency}`);
        return { applied: true, transaction: await this.get(txId) };
      }

      const wallet = card.fundingMode === 'WALLET';
      const ref = (kind: string) => `${provider}:${kind}:${ev.providerEventId}`;
      const decision = await this.db
        .prepare('SELECT approved, reason, held_amount, card_transaction_id FROM auth_decisions WHERE provider = ? AND request_id = ?')
        .get(provider, ev.providerEventId) as DecisionRow | undefined;

      // ---- declined by the network: undo our hold if we had approved it ----
      if (ev.result === 'DECLINED') {
        if (decision?.approved && decision.held_amount > 0) await this.release(card, txId, decision.held_amount, ref('release'));
        if (decision?.approved) {
          await this.db.prepare('UPDATE card_transactions SET authorized_amount = GREATEST(0, authorized_amount - ?) WHERE id = ?').run(ev.amount, txId);
        }
        await this.setStatusIfIdle(txId, 'DECLINED');
        return { applied: true, transaction: await this.get(txId) };
      }

      switch (ev.subtype) {
        case 'AUTHORIZATION':
        case 'INCREMENTAL_AUTHORIZATION': {
          if (decision?.approved) break; // hold already placed by authorize()
          // Approved without (or against) our decision: upstream default action, timeout, or no remote auth.
          if (wallet && ev.amount > 0) {
            await this.hold(card, txId, withFx(ev.amount), ref('forced_hold'), true);
            if (decision) await this.flag(txId, `network approved ${ev.providerEventId} that we declined (${decision.reason})`);
          }
          await this.db.prepare('UPDATE card_transactions SET authorized_amount = authorized_amount + ? WHERE id = ?').run(ev.amount, txId);
          break;
        }
        case 'VERIFICATION':
          break;
        case 'REVERSAL':
        case 'PARTIAL_REVERSAL': {
          if (wallet) await this.release(card, txId, withFx(ev.amount), ref('release'));
          await this.setStatusIfIdle(txId, 'REVERSED');
          break;
        }
        case 'EXPIRED_AUTHORIZATION': {
          if (wallet) await this.release(card, txId, Number.MAX_SAFE_INTEGER, ref('release'));
          await this.setStatusIfIdle(txId, 'EXPIRED');
          break;
        }
        case 'CLEARING':
        case 'PARTIAL_CLEARING': {
          if (ev.category && CREDIT_CATEGORIES.has(ev.category)) {
            await this.credit(card, txId, ev.amount, ref('refund'), wallet);
          } else {
            await this.capture(card, txId, ev.amount, ref('capture'), wallet);
            await this.chargeFee(card, txId, bpsFee(ev.amount, bps), ref('fx_fee'), wallet);
          }
          break;
        }
        case 'CLEARING_REVERSAL': {
          await this.credit(card, txId, ev.amount, ref('refund'), wallet);
          break;
        }
        default:
          await this.flag(txId, `unhandled event subtype ${ev.subtype} (${ev.providerEventId})`);
      }
      return { applied: true, transaction: await this.get(txId) };
    });
  }

  /**
   * Pull events from upstream for one card and apply them (backfill / missed webhooks).
   * Safe to run repeatedly: application is idempotent per event.
   */
  async syncCard(cardId: string, from?: string): Promise<{ fetched: number; applied: number }> {
    const card = await this.cards.get(cardId);
    if (!card.providerCardId) return { fetched: 0, applied: 0 };
    const provider = this.providers.get(card.provider);
    let cursor: string | undefined;
    let fetched = 0;
    let applied = 0;
    do {
      const page = await provider.listTransactionEvents({ providerCardId: card.providerCardId, from, cursor });
      for (const ev of page.items) {
        fetched++;
        if ((await this.applyEvent(card.provider, ev)).applied) applied++;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { fetched, applied };
  }

  // ======================= ledger primitives (inside a transaction) =======================

  private async hold(card: Card, txId: string, amount: number, reference: string, force: boolean): Promise<void> {
    await this.wallet.apply({
      userId: card.userId, currency: card.currency, type: 'AUTH_HOLD',
      availableDelta: -amount, heldDelta: amount, cardId: card.id, reference, allowOverdraft: force,
    });
    await this.db.prepare('UPDATE card_transactions SET held_amount = held_amount + ?, updated_at = ? WHERE id = ?').run(amount, nowIso(), txId);
    if (force && (await this.wallet.balance(card.userId, card.currency)).available < 0) {
      await this.flag(txId, 'wallet in overdraft after network-forced authorization');
    }
  }

  /** Release up to `amount` of this transaction's hold. */
  private async release(card: Card, txId: string, amount: number, reference: string): Promise<void> {
    const tx = await this.get(txId);
    const r = Math.min(amount, tx.heldAmount);
    if (r <= 0) return;
    await this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'AUTH_RELEASE', availableDelta: r, heldDelta: -r, cardId: card.id, reference });
    await this.db.prepare('UPDATE card_transactions SET held_amount = held_amount - ?, updated_at = ? WHERE id = ?').run(r, nowIso(), txId);
  }

  /** Clearing: consume the hold first; anything above it (tips, FX drift, offline) is debited directly. */
  private async capture(card: Card, txId: string, amount: number, reference: string, wallet: boolean): Promise<void> {
    if (wallet) {
      const tx = await this.get(txId);
      const fromHold = Math.min(amount, tx.heldAmount);
      const extra = amount - fromHold;
      await this.wallet.apply({
        userId: card.userId, currency: card.currency, type: 'CAPTURE',
        availableDelta: -extra, heldDelta: -fromHold, cardId: card.id, reference, allowOverdraft: true,
      });
      await this.db.prepare('UPDATE card_transactions SET held_amount = held_amount - ? WHERE id = ?').run(fromHold, txId);
      if (extra > 0 && (await this.wallet.balance(card.userId, card.currency)).available < 0) {
        await this.flag(txId, 'wallet in overdraft after clearing exceeded the authorized amount');
      }
    }
    await this.db
      .prepare(`UPDATE card_transactions SET captured_amount = captured_amount + ?, status = 'CLEARED', updated_at = ? WHERE id = ?`)
      .run(amount, nowIso(), txId);
  }

  /** Platform fee on a payment: consumes the remaining hold first (WALLET), then available. */
  private async chargeFee(card: Card, txId: string, fee: number, reference: string, wallet: boolean): Promise<void> {
    if (fee <= 0) return;
    const fromHold = wallet ? Math.min(fee, (await this.get(txId)).heldAmount) : 0;
    await this.wallet.apply({
      userId: card.userId, currency: card.currency, type: 'FEE', note: 'fx',
      availableDelta: -(fee - fromHold), heldDelta: -fromHold, cardId: card.id, reference, allowOverdraft: true,
    });
    await this.db
      .prepare('UPDATE card_transactions SET held_amount = held_amount - ?, fee_amount = fee_amount + ?, updated_at = ? WHERE id = ?')
      .run(fromHold, fee, nowIso(), txId);
    if ((await this.wallet.balance(card.userId, card.currency)).available < 0) await this.flag(txId, 'wallet in overdraft after FX fee');
  }

  private async credit(card: Card, txId: string, amount: number, reference: string, wallet: boolean): Promise<void> {
    if (wallet && amount > 0) {
      await this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'REFUND', availableDelta: amount, cardId: card.id, reference });
    }
    await this.db
      .prepare(`UPDATE card_transactions SET refunded_amount = refunded_amount + ?, updated_at = ? WHERE id = ?`)
      .run(amount, nowIso(), txId);
    const tx = await this.get(txId);
    if (tx.capturedAmount === 0 || tx.refundedAmount >= tx.capturedAmount) await this.setStatus(txId, 'REFUNDED');
  }

  private async upsertTransaction(
    card: Card,
    provider: string,
    providerTransactionId: string,
    merchant?: Merchant,
    fx: { merchantCurrency?: string; fxBps: number | null } = { fxBps: null },
  ): Promise<string> {
    const mc = fx.merchantCurrency && fx.merchantCurrency !== card.currency ? fx.merchantCurrency : null;
    const existing = await this.db
      .prepare('SELECT id FROM card_transactions WHERE provider = ? AND provider_transaction_id = ?')
      .get(provider, providerTransactionId) as { id: string } | undefined;
    const now = nowIso();
    if (existing) {
      if (merchant) {
        await this.db
          .prepare(
            `UPDATE card_transactions SET merchant_name = COALESCE(merchant_name, ?), merchant_mcc = COALESCE(merchant_mcc, ?),
             merchant_country = COALESCE(merchant_country, ?), updated_at = ? WHERE id = ?`,
          )
          .run(merchant.name ?? null, merchant.categoryCode ?? null, merchant.country ?? null, now, existing.id);
      }
      if (mc) {
        await this.db
          .prepare('UPDATE card_transactions SET merchant_currency = COALESCE(merchant_currency, ?), fx_fee_bps = COALESCE(fx_fee_bps, ?) WHERE id = ?')
          .run(mc, fx.fxBps, existing.id);
      }
      return existing.id;
    }
    const id = randomUUID();
    await this.db
      .prepare(
        `INSERT INTO card_transactions (id, card_id, user_id, provider, provider_transaction_id, currency, status,
                                        merchant_name, merchant_mcc, merchant_country, merchant_currency, fx_fee_bps, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, card.id, card.userId, provider, providerTransactionId, card.currency, merchant?.name ?? null, merchant?.categoryCode ?? null,
        merchant?.country ?? null, mc, mc ? fx.fxBps : null, now, now);
    return id;
  }

  /** Only move PENDING transactions into a closing state; CLEARED/REFUNDED win over late reversals. */
  private async setStatusIfIdle(txId: string, status: TransactionStatus): Promise<void> {
    await this.db.prepare(`UPDATE card_transactions SET status = ?, updated_at = ? WHERE id = ? AND status = 'PENDING' AND held_amount = 0`).run(status, nowIso(), txId);
  }

  private async setStatus(txId: string, status: TransactionStatus): Promise<void> {
    await this.db.prepare('UPDATE card_transactions SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), txId);
  }

  private async flag(txId: string, note: string): Promise<void> {
    this.log.warn({ txId, note }, 'transaction needs review');
    await this.db
      .prepare(`UPDATE card_transactions SET needs_review = 1, review_note = COALESCE(review_note || '; ', '') || ?, updated_at = ? WHERE id = ?`)
      .run(note, nowIso(), txId);
  }
}
