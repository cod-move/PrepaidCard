// Card lifecycle. Two funding modes (see FundingMode):
//  PREFUNDED: the card's ALL_TIME limit == money reserved from the wallet. At a terminal state the
//             unspent remainder (upstream remaining-limit) goes back to `available`, the rest is spend.
//  WALLET:    nothing reserved; TransactionService authorizes each payment against the wallet in
//             real time. Upstream limits are only a safety net (per-transaction cap, optional total cap).

import { randomUUID } from 'node:crypto';
import { assertMinorAmount } from '../domain/money.ts';
import { TERMINAL_CARD_STATUSES, type CardControls, type CardFormFactor, type CardStatus, type FundingMode } from '../domain/types.ts';
import { nowIso, transaction, type Db } from '../db/database.ts';
import { AppError, badRequest, conflict, notFound } from '../errors.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { ProviderError, type ProviderCard, type SensitiveCardDetails } from '../providers/types.ts';
import type { CardholderService } from './cardholders.ts';
import type { WalletService } from './wallet.ts';

export interface Card {
  id: string;
  userId: string;
  cardholderId: string;
  provider: string;
  providerCardId: string | null;
  status: CardStatus;
  formFactor: CardFormFactor;
  fundingMode: FundingMode;
  currency: string;
  /** PREFUNDED: total amount funded onto the card (minor units) = its ALL_TIME limit. WALLET: 0. */
  allocatedAmount: number;
  controls: CardControls;
  maskedPan: string | null;
  brand: string | null;
  nickname: string | null;
  failureReason: string | null;
  settledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  user_id: string;
  cardholder_id: string;
  provider: string;
  provider_card_id: string | null;
  idempotency_key: string;
  status: CardStatus;
  form_factor: CardFormFactor;
  funding_mode: FundingMode;
  currency: string;
  allocated_amount: number;
  controls_json: string;
  masked_pan: string | null;
  brand: string | null;
  nickname: string | null;
  failure_reason: string | null;
  settled_at: string | null;
  created_at: string;
  updated_at: string;
}

const toCard = (r: Row): Card => ({
  id: r.id,
  userId: r.user_id,
  cardholderId: r.cardholder_id,
  provider: r.provider,
  providerCardId: r.provider_card_id,
  status: r.status,
  formFactor: r.form_factor,
  fundingMode: r.funding_mode,
  currency: r.currency,
  allocatedAmount: Number(r.allocated_amount),
  controls: JSON.parse(r.controls_json) as CardControls,
  maskedPan: r.masked_pan,
  brand: r.brand,
  nickname: r.nickname,
  failureReason: r.failure_reason,
  settledAt: r.settled_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface IssueCardRequest {
  cardholderId: string;
  /** Client-generated; retry with the same key after a timeout to resume instead of double-issuing. */
  idempotencyKey: string;
  currency: string;
  /** Defaults to PREFUNDED. WALLET needs a provider with remote authorization. */
  fundingMode?: FundingMode;
  /**
   * PREFUNDED: amount to fund onto the card (required) — becomes its ALL_TIME limit.
   * WALLET:    optional lifetime spend cap (nothing is reserved).
   */
  amount?: number;
  /** Required for WALLET cards (upstream needs at least one limit). */
  perTransactionLimit?: number;
  singleUse?: boolean;
  allowedMerchantCategories?: string[];
  allowedMerchantCountries?: string[];
  nickname?: string;
  autoCloseDate?: string;
  /** Operator/user name recorded upstream as the requester. */
  createdBy: string;
}

export interface CardServiceOptions {
  logger?: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
}

export class CardService {
  private readonly db: Db;
  private readonly providers: ProviderRegistry;
  private readonly cardholders: CardholderService;
  private readonly wallet: WalletService;
  private readonly log: NonNullable<CardServiceOptions['logger']>;

  constructor(db: Db, providers: ProviderRegistry, cardholders: CardholderService, wallet: WalletService, opts: CardServiceOptions = {}) {
    this.db = db;
    this.providers = providers;
    this.cardholders = cardholders;
    this.wallet = wallet;
    this.log = opts.logger ?? { warn: () => {}, error: () => {} };
  }

  // ---------------- queries ----------------

  get(id: string): Card {
    const row = this.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('Card');
    return toCard(row);
  }

  findByProviderId(provider: string, providerCardId: string): Card | undefined {
    const row = this.db.prepare('SELECT * FROM cards WHERE provider = ? AND provider_card_id = ?').get(provider, providerCardId) as Row | undefined;
    return row ? toCard(row) : undefined;
  }

  listByUser(userId: string): Card[] {
    return (this.db.prepare('SELECT * FROM cards WHERE user_id = ? ORDER BY created_at DESC').all(userId) as unknown as Row[]).map(toCard);
  }

  // ---------------- issue ----------------

  async issue(userId: string, req: IssueCardRequest): Promise<Card> {
    const existing = this.db.prepare('SELECT * FROM cards WHERE idempotency_key = ?').get(req.idempotencyKey) as Row | undefined;
    if (existing) {
      if (existing.user_id !== userId) throw conflict('idempotency_key_reused', 'idempotencyKey belongs to another request');
      // A previous attempt timed out before upstream confirmed: resume it with the same key.
      return existing.status === 'CREATING' ? this.createUpstream(toCard(existing), req) : toCard(existing);
    }

    const fundingMode: FundingMode = req.fundingMode ?? 'PREFUNDED';
    if (req.amount !== undefined) {
      assertMinorAmount(req.amount);
      if (req.amount === 0) throw badRequest('invalid_amount', 'amount must be > 0');
    }
    if (req.perTransactionLimit !== undefined) {
      assertMinorAmount(req.perTransactionLimit, 'perTransactionLimit');
      if (req.perTransactionLimit === 0) throw badRequest('invalid_limit', 'perTransactionLimit must be > 0');
      if (req.amount !== undefined && req.perTransactionLimit > req.amount) throw badRequest('invalid_limit', 'perTransactionLimit must be ≤ amount');
    }
    if (fundingMode === 'PREFUNDED' && req.amount === undefined) throw badRequest('invalid_amount', 'amount is required for PREFUNDED cards');
    if (fundingMode === 'WALLET' && req.perTransactionLimit === undefined) {
      throw badRequest('invalid_limit', 'perTransactionLimit is required for WALLET cards');
    }

    const holder = this.cardholders.get(req.cardholderId);
    if (holder.userId !== userId) throw notFound('Cardholder');
    if (holder.status !== 'READY') throw conflict('cardholder_not_ready', `Cardholder status is ${holder.status}, must be READY`);
    if (fundingMode === 'WALLET' && !this.providers.get(holder.provider).remoteAuth) {
      throw badRequest('funding_mode_unsupported', `Provider ${holder.provider} has no remote authorization configured; WALLET cards are unavailable`);
    }

    const currency = req.currency.toUpperCase();
    const allocated = fundingMode === 'PREFUNDED' ? req.amount! : 0;
    const controls: CardControls = {
      currency,
      limits: [
        ...(req.amount !== undefined ? [{ interval: 'ALL_TIME' as const, amount: req.amount }] : []),
        ...(req.perTransactionLimit ? [{ interval: 'PER_TRANSACTION' as const, amount: req.perTransactionLimit }] : []),
      ],
      singleUse: req.singleUse,
      allowedMerchantCategories: req.allowedMerchantCategories,
      allowedMerchantCountries: req.allowedMerchantCountries,
    };

    const id = randomUUID();
    const now = nowIso();
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO cards (id, user_id, cardholder_id, provider, idempotency_key, status, form_factor, funding_mode, currency,
                              allocated_amount, controls_json, nickname, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'CREATING', 'VIRTUAL', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, holder.id, holder.provider, req.idempotencyKey, fundingMode, currency, allocated, JSON.stringify(controls), req.nickname ?? null, now, now);
      if (allocated > 0) {
        this.wallet.apply({ userId, currency, type: 'CARD_RESERVE', availableDelta: -allocated, reservedDelta: allocated, cardId: id });
      }
    });

    return this.createUpstream(this.get(id), req);
  }

  private async createUpstream(card: Card, req: Pick<IssueCardRequest, 'createdBy' | 'autoCloseDate'>): Promise<Card> {
    const holder = this.cardholders.get(card.cardholderId);
    const provider = this.providers.get(card.provider);
    let upstream: ProviderCard;
    try {
      upstream = await provider.createCard({
        idempotencyKey: this.upstreamKey(card),
        providerCardholderId: holder.providerCardholderId,
        formFactor: card.formFactor,
        personalized: holder.type === 'INDIVIDUAL',
        controls: card.controls,
        nickname: card.nickname ?? undefined,
        metadata: { platform_card_id: card.id.slice(0, 36), user_id: card.userId.slice(0, 36) },
        createdBy: req.createdBy,
        autoCloseDate: req.autoCloseDate,
      });
    } catch (err) {
      if (err instanceof ProviderError && !err.retryable) {
        await this.markFailed(card, err.message);
        throw new AppError(502, 'upstream_rejected', err.message);
      }
      // Outcome unknown (timeout / 5xx / 429): keep the reservation, let the client retry with the same key.
      this.log.warn({ cardId: card.id, err }, 'card creation outcome unknown; awaiting retry');
      throw new AppError(503, 'upstream_pending', 'Upstream did not confirm card creation. Retry with the same idempotencyKey.');
    }

    this.db
      .prepare(
        `UPDATE cards SET provider_card_id = ?, status = ?, raw_status = ?, masked_pan = ?, brand = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(upstream.providerId, upstream.status, upstream.rawStatus, upstream.maskedPan ?? null, upstream.brand ?? null, nowIso(), card.id);

    if (TERMINAL_CARD_STATUSES.has(upstream.status)) await this.settle(this.get(card.id));
    return this.get(card.id);
  }

  /** request_id sent upstream. Derived from our card id so it is stable across retries. */
  private upstreamKey(card: Card): string {
    return card.id;
  }

  private async markFailed(card: Card, reason: string): Promise<void> {
    this.db.prepare(`UPDATE cards SET status = 'FAILED', failure_reason = ?, updated_at = ? WHERE id = ?`).run(reason.slice(0, 500), nowIso(), card.id);
    await this.settle(this.get(card.id));
  }

  // ---------------- lifecycle ----------------

  freeze(id: string): Promise<Card> {
    return this.changeStatus(id, 'INACTIVE');
  }

  unfreeze(id: string): Promise<Card> {
    return this.changeStatus(id, 'ACTIVE');
  }

  /** Closes upstream, then refunds the unspent remainder to the wallet. */
  async close(id: string): Promise<Card> {
    const card = this.get(id);
    if (card.status === 'CLOSED') return card.settledAt ? card : this.settle(card);
    return this.changeStatus(id, 'CLOSED');
  }

  private async changeStatus(id: string, status: 'ACTIVE' | 'INACTIVE' | 'CLOSED'): Promise<Card> {
    const card = this.requireLive(id);
    const upstream = await this.providers.get(card.provider).updateCard(card.providerCardId!, { status });
    return this.applyUpstream(card, upstream);
  }

  /**
   * Add funds to a live card: reserve from wallet, then raise the upstream ALL_TIME limit.
   * If upstream fails, reconcile against upstream's actual limit before deciding to roll back.
   */
  async topUp(id: string, amount: number): Promise<Card> {
    assertMinorAmount(amount);
    if (amount === 0) throw badRequest('invalid_amount', 'amount must be > 0');
    const card = this.requireLive(id);
    if (card.fundingMode !== 'PREFUNDED') throw conflict('not_prefunded', 'Only PREFUNDED cards can be topped up; WALLET cards spend the wallet directly');
    if (card.controls.singleUse) throw conflict('single_use_card', 'Single-use cards cannot be topped up');

    const newTotal = card.allocatedAmount + amount;
    const newControls: CardControls = {
      ...card.controls,
      limits: card.controls.limits.map((l) => (l.interval === 'ALL_TIME' ? { ...l, amount: newTotal } : l)),
    };

    transaction(this.db, () => {
      this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_RESERVE', availableDelta: -amount, reservedDelta: amount, cardId: card.id });
      this.db
        .prepare('UPDATE cards SET allocated_amount = ?, controls_json = ?, updated_at = ? WHERE id = ?')
        .run(newTotal, JSON.stringify(newControls), nowIso(), card.id);
    });

    const provider = this.providers.get(card.provider);
    try {
      const upstream = await provider.updateCard(card.providerCardId!, { controls: newControls });
      return this.applyUpstream(this.get(id), upstream);
    } catch (err) {
      const applied = await provider
        .getRemainingLimits(card.providerCardId!)
        .then((r) => r.limits.find((l) => l.interval === 'ALL_TIME')?.amount === newTotal)
        .catch(() => undefined);
      if (applied === true) return this.get(id);
      if (applied === undefined) {
        // Can't tell: keep the money reserved (safe for the platform) and flag for reconciliation.
        this.log.error({ cardId: id, amount, err }, 'top-up outcome unknown; needs manual reconciliation');
        throw new AppError(503, 'upstream_pending', 'Top-up outcome unknown; funds held pending reconciliation');
      }
      transaction(this.db, () => {
        this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_RELEASE', availableDelta: amount, reservedDelta: -amount, cardId: card.id });
        this.db
          .prepare('UPDATE cards SET allocated_amount = ?, controls_json = ?, updated_at = ? WHERE id = ?')
          .run(card.allocatedAmount, JSON.stringify(card.controls), nowIso(), card.id);
      });
      throw err instanceof ProviderError ? new AppError(502, 'upstream_rejected', err.message) : err;
    }
  }

  /** Full PAN/CVV. Never persisted or logged by the platform; callers must not cache it. */
  async sensitiveDetails(id: string): Promise<SensitiveCardDetails> {
    const card = this.requireLive(id);
    return this.providers.get(card.provider).getSensitiveDetails(card.providerCardId!);
  }

  async remainingLimits(id: string) {
    const card = this.get(id);
    if (!card.providerCardId) throw conflict('card_not_issued', 'Card was never issued upstream');
    return this.providers.get(card.provider).getRemainingLimits(card.providerCardId);
  }

  /** Webhook entry point. Returns false when the card is unknown locally. */
  async applyProviderStatus(provider: string, providerCardId: string, status: CardStatus): Promise<boolean> {
    const row = this.db.prepare('SELECT * FROM cards WHERE provider = ? AND provider_card_id = ?').get(provider, providerCardId) as Row | undefined;
    if (!row) return false;
    await this.applyUpstream(toCard(row), { providerId: providerCardId, status, rawStatus: status });
    return true;
  }

  // ---------------- internals ----------------

  private requireLive(id: string): Card {
    const card = this.get(id);
    if (!card.providerCardId || card.status === 'CREATING') throw conflict('card_not_issued', 'Card is not issued yet');
    if (TERMINAL_CARD_STATUSES.has(card.status)) throw conflict('card_terminal', `Card is ${card.status}`);
    return card;
  }

  private async applyUpstream(card: Card, upstream: ProviderCard): Promise<Card> {
    // Terminal states are sticky: a late/out-of-order event must not resurrect a closed card.
    if (!TERMINAL_CARD_STATUSES.has(card.status)) {
      this.db
        .prepare('UPDATE cards SET status = ?, raw_status = ?, masked_pan = COALESCE(?, masked_pan), updated_at = ? WHERE id = ?')
        .run(upstream.status, upstream.rawStatus, upstream.maskedPan ?? null, nowIso(), card.id);
    }
    const updated = this.get(card.id);
    if (TERMINAL_CARD_STATUSES.has(updated.status) && !updated.settledAt) return this.settle(updated);
    return updated;
  }

  /**
   * Return unspent funds to the wallet. Idempotent (guarded by settled_at).
   * Remaining = upstream's ALL_TIME remaining; if the card never existed upstream, everything is returned.
   */
  private async settle(card: Card): Promise<Card> {
    if (card.settledAt) return card;
    if (card.fundingMode === 'WALLET') {
      // Nothing reserved. Pending holds are resolved by their reversal/expiry/clearing events.
      this.db.prepare('UPDATE cards SET settled_at = ?, updated_at = ? WHERE id = ? AND settled_at IS NULL').run(nowIso(), nowIso(), card.id);
      return this.get(card.id);
    }
    let remaining = card.allocatedAmount;
    if (card.providerCardId) {
      const limits = await this.providers.get(card.provider).getRemainingLimits(card.providerCardId);
      const allTime = limits.limits.find((l) => l.interval === 'ALL_TIME');
      if (!allTime) throw new Error(`Card ${card.id} has no ALL_TIME limit upstream; cannot settle automatically`);
      remaining = Math.max(0, Math.min(allTime.remaining, card.allocatedAmount));
    }
    const spent = card.allocatedAmount - remaining;

    transaction(this.db, () => {
      const fresh = this.db.prepare('SELECT settled_at FROM cards WHERE id = ?').get(card.id) as { settled_at: string | null };
      if (fresh.settled_at) return;
      if (remaining > 0) {
        this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_RELEASE', availableDelta: remaining, reservedDelta: -remaining, cardId: card.id });
      }
      if (spent > 0) {
        this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_SPEND', availableDelta: 0, reservedDelta: -spent, cardId: card.id });
      }
      this.db.prepare('UPDATE cards SET settled_at = ?, updated_at = ? WHERE id = ?').run(nowIso(), nowIso(), card.id);
    });
    return this.get(card.id);
  }
}
