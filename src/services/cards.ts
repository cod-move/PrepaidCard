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
import { ProviderError, type CardDetailsDisplay, type ProviderCard } from '../providers/types.ts';
import type { CardholderService } from './cardholders.ts';
import type { CouponQuote, CouponService } from './coupons.ts';
import type { ReferralService } from './referrals.ts';
import { productAllows, type AmountRange, type CardKind, type CardProduct, type FeeService } from './fees.ts';
import type { WalletService } from './wallet.ts';

/** What importing an issuer-side card would do (amounts in minor units of currency). */
export interface CardImportPreview {
  channel: string;
  providerCardId: string;
  status: CardStatus;
  maskedPan: string | null;
  brand: string | null;
  nickname: string | null;
  currency: string;
  /** ALL_TIME limit: becomes the card's funds (allocated amount). */
  limit: number;
  /** Unspent part of the limit: taken from the user's wallet. */
  remaining: number;
  /** Spent before the import: paid outside the platform. */
  spentBefore: number;
  perTransactionLimit: number | null;
  singleUse: boolean;
  /** The card's cardholder is not on the platform yet and becomes the user's. */
  newCardholder: boolean;
  walletAvailable: number;
}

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
  productId: string | null;
  /** Platform issuing fee charged from the wallet (minor units, card currency), after any coupon. */
  issueFee: number;
  /** Card-issue coupon used, if any. */
  couponId: string | null;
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
  product_id: string | null;
  issue_fee: number;
  coupon_id?: string | null;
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
  productId: r.product_id,
  issueFee: Number(r.issue_fee ?? 0),
  couponId: r.coupon_id ?? null,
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
  /** Card product (BIN). Defaults to the first enabled product, if any are configured. */
  productId?: string;
  /** Card-issue coupon code: lowers the issue fee, and may bind the user to the coupon's referrer. */
  couponCode?: string;
}

export interface CardServiceOptions {
  logger?: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
  fees?: FeeService;
  /** Max live cards of a kind for a user (0 = unlimited). Checked atomically with the insert. */
  maxCards?: (userId: string, kind: CardKind) => Promise<number>;
  /** Platform-wide card amount ranges; a product's own range wins. */
  defaultAmountRanges?: () => Record<CardKind, AmountRange>;
  coupons?: CouponService;
  referrals?: ReferralService;
}

const NO_RANGE: AmountRange = { min: 0, max: 0 };
const fmt = (minor: number, currency: string) => `${(minor / 100).toFixed(2)} ${currency}`;

const TERMINAL_SQL = [...TERMINAL_CARD_STATUSES].map((st) => `'${st}'`).join(', ');

export class CardService {
  private readonly db: Db;
  private readonly providers: ProviderRegistry;
  private readonly cardholders: CardholderService;
  private readonly wallet: WalletService;
  private readonly log: NonNullable<CardServiceOptions['logger']>;
  private readonly fees: FeeService | undefined;
  private readonly maxCards: (userId: string, kind: CardKind) => Promise<number>;
  private readonly defaultAmountRanges: () => Record<CardKind, AmountRange>;
  private readonly coupons: CouponService | undefined;
  private readonly referrals: ReferralService | undefined;

  constructor(db: Db, providers: ProviderRegistry, cardholders: CardholderService, wallet: WalletService, opts: CardServiceOptions = {}) {
    this.db = db;
    this.coupons = opts.coupons;
    this.referrals = opts.referrals;
    this.providers = providers;
    this.cardholders = cardholders;
    this.wallet = wallet;
    this.log = opts.logger ?? { warn: () => {}, error: () => {} };
    this.fees = opts.fees;
    this.maxCards = opts.maxCards ?? (async () => 0);
    this.defaultAmountRanges = opts.defaultAmountRanges ?? (() => ({ regular: NO_RANGE, singleUse: NO_RANGE }));
  }

  /**
   * Product to issue: the requested one (must be enabled), or else the first enabled product on
   * `channel` (any issuable channel when omitted). null when no products are configured.
   */
  async resolveProduct(productId: string | undefined, channel?: string): Promise<CardProduct | null> {
    if (!this.fees) return null;
    if (productId) {
      const p = await this.fees.getProduct(productId);
      if (!p.enabled || !this.providers.issuable(this.channelOf(p))) throw badRequest('product_unavailable', '该卡产品暂不可用');
      return p;
    }
    return (await this.fees.listProducts({ enabledOnly: true })).find((p) => (channel ? this.channelOf(p) === channel : this.providers.issuable(this.channelOf(p)))) ?? null;
  }

  /** Amount range for a kind of card: the product's own, else the platform default. */
  amountRange(product: CardProduct | null, kind: CardKind): AmountRange {
    return product?.limits[kind] ?? this.defaultAmountRanges()[kind];
  }

  /** Channel a product issues on (products without one use the default channel). */
  channelOf(product: CardProduct | null): string {
    return product?.provider ?? this.providers.defaultNameOf();
  }

  /** Cards of a kind that count against the per-user limit (everything not in a terminal state). */
  async liveCount(userId: string, kind: CardKind): Promise<number> {
    return Number((await this.db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND single_use = ? AND status NOT IN (${TERMINAL_SQL}) AND deleted_at IS NULL`)
      .get(userId, kind === 'singleUse' ? 1 : 0) as { n: number }).n);
  }

  /** Per-kind card limits (max 0 = unlimited) and how many live cards count against them. */
  async cardQuota(userId: string): Promise<Record<CardKind, { max: number; used: number }>> {
    const q = async (kind: CardKind) => ({ max: await this.maxCards(userId, kind), used: await this.liveCount(userId, kind) });
    return { regular: await q('regular'), singleUse: await q('singleUse') };
  }

  // ---------------- queries ----------------

  async get(id: string): Promise<Card> {
    const row = await this.db.prepare('SELECT * FROM cards WHERE id = ? AND deleted_at IS NULL').get(id) as Row | undefined;
    if (!row) throw notFound('Card');
    return toCard(row);
  }

  async findByProviderId(provider: string, providerCardId: string): Promise<Card | undefined> {
    const row = await this.db.prepare('SELECT * FROM cards WHERE provider = ? AND provider_card_id = ?').get(provider, providerCardId) as Row | undefined;
    return row ? toCard(row) : undefined;
  }

  /** Admin listing with optional filters. */
  async list(filter: { status?: string; userId?: string; q?: string; limit?: number; offset?: number } = {}): Promise<{ items: Array<Card & { userEmail: string }>; total: number }> {
    const where: string[] = ['c.deleted_at IS NULL'];
    const args: string[] = [];
    if (filter.status) { where.push('c.status = ?'); args.push(filter.status); }
    if (filter.userId) { where.push('c.user_id = ?'); args.push(filter.userId); }
    if (filter.q) {
      where.push('(u.email ILIKE ? OR c.nickname ILIKE ? OR c.masked_pan ILIKE ? OR c.id = ?)');
      args.push(`%${filter.q}%`, `%${filter.q}%`, `%${filter.q}%`, filter.q);
    }
    const w = `WHERE ${where.join(' AND ')}`;
    const total = Number((await this.db.prepare(`SELECT COUNT(*) AS n FROM cards c JOIN users u ON u.id = c.user_id ${w}`).get(...args) as { n: number }).n);
    const rows = await this.db
      .prepare(`SELECT c.*, u.email AS user_email FROM cards c JOIN users u ON u.id = c.user_id ${w} ORDER BY c.created_at DESC LIMIT ? OFFSET ?`)
      .all(...args, filter.limit ?? 50, filter.offset ?? 0) as unknown as Array<Row & { user_email: string }>;
    return { items: rows.map((r) => ({ ...toCard(r), userEmail: r.user_email })), total };
  }

  async countByStatus(): Promise<Record<string, number>> {
    const rows = await this.db.prepare('SELECT status, COUNT(*) AS n FROM cards WHERE deleted_at IS NULL GROUP BY status').all() as Array<{ status: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  async listByUser(userId: string): Promise<Card[]> {
    return (await this.db.prepare('SELECT * FROM cards WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC').all(userId) as unknown as Row[]).map(toCard);
  }

  // ---------------- issue ----------------

  async issue(userId: string, req: IssueCardRequest): Promise<Card> {
    const existing = await this.db.prepare('SELECT * FROM cards WHERE idempotency_key = ?').get(req.idempotencyKey) as Row | undefined;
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

    const holder = await this.cardholders.get(req.cardholderId);
    if (holder.userId !== userId) throw notFound('Cardholder');
    if (holder.status !== 'READY') throw conflict('cardholder_not_ready', `Cardholder status is ${holder.status}, must be READY`);
    if (!this.providers.issuable(holder.provider)) throw conflict('channel_disabled', '该发卡渠道已暂停开卡');
    if (fundingMode === 'WALLET' && !this.providers.get(holder.provider).remoteAuth) {
      throw badRequest('funding_mode_unsupported', `Provider ${holder.provider} has no remote authorization configured; WALLET cards are unavailable`);
    }

    const currency = req.currency.toUpperCase();
    const allocated = fundingMode === 'PREFUNDED' ? req.amount! : 0;
    // A product belongs to one channel; the card is issued there, so the cardholder must be on it too.
    const product = req.productId ? await this.resolveProduct(req.productId) : await this.resolveProduct(undefined, holder.provider);
    if (product && this.channelOf(product) !== holder.provider) {
      throw badRequest('product_channel_mismatch', `Card product ${product.name} is issued on channel ${this.channelOf(product)}, cardholder is on ${holder.provider}`);
    }
    // Card type: the channel must issue single-use cards, and the product must offer this kind.
    const kind: CardKind = req.singleUse ? 'singleUse' : 'regular';
    if (req.singleUse && !this.providers.singleUse(holder.provider)) throw badRequest('single_use_unavailable', '该渠道不支持一次性卡');
    if (!productAllows(product, kind)) {
      throw badRequest('card_type_unavailable', req.singleUse ? '该卡产品不支持一次性卡' : '该卡产品只能开一次性卡');
    }
    // PREFUNDED: the amount loaded. WALLET: the lifetime cap if set, else the per-transaction limit.
    const cardAmount = fundingMode === 'PREFUNDED' ? req.amount! : (req.amount ?? req.perTransactionLimit!);
    const range = this.amountRange(product, kind);
    const label = req.singleUse ? '一次性卡' : '普通卡';
    if (cardAmount < range.min) throw badRequest('amount_below_min', `${label}额度不能低于 ${fmt(range.min, req.currency.toUpperCase())}`);
    if (range.max > 0 && cardAmount > range.max) throw badRequest('amount_above_max', `${label}额度不能超过 ${fmt(range.max, req.currency.toUpperCase())}`);

    const productId = product?.id ?? null;
    const fullFee = await this.fees?.issueFee(userId, productId, currency, kind === 'singleUse') ?? 0;
    const coupon = await this.quoteCoupon(userId, req.couponCode, { currency, productId, fee: fullFee });
    const issueFee = fullFee - (coupon?.discount ?? 0);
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
    await transaction(this.db, async () => {
      const max = await this.maxCards(userId, kind);
      if (max > 0 && await this.liveCount(userId, kind) >= max) {
        throw new AppError(409, 'card_limit_reached', `每个账户最多持有 ${max} 张${label}（已注销的不计）`);
      }
      await this.db
        .prepare(
          `INSERT INTO cards (id, user_id, cardholder_id, provider, idempotency_key, status, form_factor, funding_mode, currency,
                              allocated_amount, controls_json, nickname, product_id, issue_fee, single_use, coupon_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'CREATING', 'VIRTUAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, holder.id, holder.provider, req.idempotencyKey, fundingMode, currency, allocated, JSON.stringify(controls), req.nickname ?? null, productId, issueFee, req.singleUse ? 1 : 0, coupon?.coupon.id ?? null, now, now);
      if (coupon) {
        await this.coupons!.redeem(userId, id, currency, coupon);
        // Bound before the fee is charged, so the referrer already earns on this card's fee.
        if (coupon.coupon.referrerId) await this.referrals?.bind(userId, coupon.coupon.referrerId, coupon.coupon.id);
      }
      if (issueFee > 0) {
        await this.wallet.apply({ userId, currency, type: 'FEE', availableDelta: -issueFee, cardId: id, reference: `fee:issue:${id}`, note: 'issue' });
      }
      if (allocated > 0) {
        await this.wallet.apply({ userId, currency, type: 'CARD_RESERVE', availableDelta: -allocated, reservedDelta: allocated, cardId: id });
      }
    });

    return this.createUpstream(await this.get(id), req);
  }

  private async createUpstream(card: Card, req: Pick<IssueCardRequest, 'createdBy' | 'autoCloseDate'>): Promise<Card> {
    const holder = await this.cardholders.get(card.cardholderId);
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
        bin: card.productId && this.fees ? ((await this.fees.getProduct(card.productId)).bin ?? undefined) : undefined,
      });
    } catch (err) {
      if (err instanceof ProviderError && !err.retryable) {
        await this.markFailed(card, err.message);
        throw new AppError(424, 'upstream_rejected', err.message);
      }
      // Outcome unknown (timeout / 5xx / 429): keep the reservation, let the client retry with the same key.
      this.log.warn({ cardId: card.id, err }, 'card creation outcome unknown; awaiting retry');
      throw new AppError(503, 'upstream_pending', 'Upstream did not confirm card creation. Retry with the same idempotencyKey.');
    }

    await this.db
      .prepare(
        `UPDATE cards SET provider_card_id = ?, status = ?, raw_status = ?, masked_pan = ?, brand = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(upstream.providerId, upstream.status, upstream.rawStatus, upstream.maskedPan ?? null, upstream.brand ?? null, nowIso(), card.id);

    if (TERMINAL_CARD_STATUSES.has(upstream.status)) await this.settle(await this.get(card.id));
    return this.get(card.id);
  }

  /** request_id sent upstream. Derived from our card id so it is stable across retries. */
  private upstreamKey(card: Card): string {
    return card.id;
  }

  /** The coupon's effect on this card, or null without a code. Throws when the code does not apply. */
  async quoteCoupon(userId: string, code: string | undefined, ctx: { currency: string; productId: string | null; fee: number }): Promise<CouponQuote | null> {
    if (!code?.trim()) return null;
    if (!this.coupons) throw badRequest('coupons_unavailable', '暂不支持开卡券');
    return this.coupons.quote(userId, code, ctx);
  }

  private async markFailed(card: Card, reason: string): Promise<void> {
    await this.db.prepare(`UPDATE cards SET status = 'FAILED', failure_reason = ?, updated_at = ? WHERE id = ?`).run(reason.slice(0, 500), nowIso(), card.id);
    await this.coupons?.release(card.id);
    if (card.issueFee > 0) {
      await transaction(this.db, async () => {
        if (await this.wallet.hasReference(`fee:issue-refund:${card.id}`)) return;
        await this.wallet.apply({
          userId: card.userId, currency: card.currency, type: 'FEE_REFUND', availableDelta: card.issueFee,
          cardId: card.id, reference: `fee:issue-refund:${card.id}`, note: 'issue',
        });
      });
    }
    await this.settle(await this.get(card.id));
  }

  // ---------------- import ----------------

  /**
   * Admin: what importing a card opened at the issuer directly (e.g. by hand in Airwallex) would do, or
   * why it can't be imported. Writes nothing. See importCard.
   */
  async previewImport(userId: string, channel: string, providerCardId: string): Promise<CardImportPreview> {
    if (!this.providers.has(channel)) throw badRequest('unknown_channel', `没有这个发卡渠道：${channel}`);
    const id = providerCardId.trim();
    if (!id) throw badRequest('invalid_card_id', '请填写渠道卡片 ID');
    const taken = await this.findByProviderId(channel, id);
    if (taken) throw conflict('card_already_imported', taken.userId === userId ? '这张卡已经在该用户的账号里了' : '这张卡已经属于平台上的另一个用户');
    const provider = this.providers.get(channel);
    const upstream = await provider.getCard(id);
    if (TERMINAL_CARD_STATUSES.has(upstream.status)) throw conflict('card_closed', `这张卡在渠道的状态是 ${upstream.rawStatus}，已不能使用，不能导入`);
    if (!upstream.providerCardholderId) throw conflict('card_cardholder_unknown', '读不到这张卡的持卡人，不能导入');
    const limit = upstream.controls?.limits.find((l) => l.interval === 'ALL_TIME')?.amount;
    if (!upstream.controls || limit === undefined) {
      throw conflict('card_no_total_limit', '这张卡在渠道没有设置总额度（ALL_TIME），平台无法按预存卡管理。请先在渠道给它设置总额度再导入');
    }
    const currency = upstream.controls.currency.toUpperCase();
    const limits = await provider.getRemainingLimits(id);
    const allTime = limits.limits.find((l) => l.interval === 'ALL_TIME');
    if (!allTime || limits.currency.toUpperCase() !== currency) throw conflict('limits_unknown', '读不到这张卡的剩余额度，暂时不能导入');
    const remaining = Math.max(0, Math.min(allTime.remaining, limit));
    const { adopted } = await this.cardholders.adopt(userId, channel, upstream.providerCardholderId, { preview: true });
    return {
      channel,
      providerCardId: id,
      status: upstream.status,
      maskedPan: upstream.maskedPan ?? null,
      brand: upstream.brand ?? null,
      nickname: upstream.nickname ?? null,
      currency,
      limit,
      remaining,
      spentBefore: limit - remaining,
      perTransactionLimit: upstream.controls.limits.find((l) => l.interval === 'PER_TRANSACTION')?.amount ?? null,
      singleUse: Boolean(upstream.controls.singleUse),
      newCardholder: adopted,
      walletAvailable: (await this.wallet.balance(userId, currency)).available,
    };
  }

  /**
   * Admin: put a card opened at the issuer directly into a user's account as a PREFUNDED card. Its ALL_TIME
   * limit becomes the card's funds; what is left on it (remaining limit) is reserved from the user's wallet,
   * and what was spent before the import counts as paid outside the platform. From then on it works like a
   * card issued here: top-ups, limits, freeze, cancel (unspent funds back to the wallet), transactions.
   * Transactions from before the import are not fetched, so no platform fee is charged on them.
   */
  async importCard(userId: string, channel: string, providerCardId: string, opts: { nickname?: string } = {}): Promise<{ card: Card; preview: CardImportPreview }> {
    const preview = await this.previewImport(userId, channel, providerCardId);
    if (preview.walletAvailable < preview.remaining) {
      throw new AppError(402, 'insufficient_funds', `用户钱包 ${preview.currency} 可用余额不足：需要 ${fmt(preview.remaining, preview.currency)}，可用 ${fmt(preview.walletAvailable, preview.currency)}`);
    }
    const upstream = await this.providers.get(channel).getCard(preview.providerCardId);
    const { cardholder } = await this.cardholders.adopt(userId, channel, upstream.providerCardholderId!);
    const controls: CardControls = { ...upstream.controls!, currency: preview.currency };
    const id = randomUUID();
    const now = nowIso();
    await transaction(this.db, async () => {
      if (await this.findByProviderId(channel, preview.providerCardId)) throw conflict('card_already_imported', '这张卡已经在平台上了');
      await this.db
        .prepare(
          `INSERT INTO cards (id, user_id, cardholder_id, provider, provider_card_id, idempotency_key, status, raw_status, form_factor, funding_mode,
                              currency, allocated_amount, controls_json, masked_pan, brand, nickname, product_id, issue_fee, single_use, coupon_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'VIRTUAL', 'PREFUNDED', ?, ?, ?, ?, ?, ?, NULL, 0, ?, NULL, ?, ?)`,
        )
        .run(
          id, userId, cardholder!.id, channel, preview.providerCardId, `import:${channel}:${preview.providerCardId}`, upstream.status, upstream.rawStatus,
          preview.currency, preview.limit, JSON.stringify(controls), upstream.maskedPan ?? null, upstream.brand ?? null,
          opts.nickname?.trim() || upstream.nickname || null, controls.singleUse ? 1 : 0, now, now,
        );
      // Reserved = the whole limit, like any PREFUNDED card; only the unspent part comes out of the wallet.
      await this.wallet.apply({
        userId, currency: preview.currency, type: 'CARD_RESERVE', availableDelta: -preview.remaining, reservedDelta: preview.limit,
        cardId: id, reference: `import:${id}`, note: `导入渠道卡片（导入前已用 ${fmt(preview.spentBefore, preview.currency)}）`,
      });
    });
    return { card: await this.get(id), preview };
  }

  // ---------------- lifecycle ----------------

  /**
   * Admin: delete a card that failed to issue. It never existed upstream and its issue fee and
   * reserve were returned when it failed; the row is kept (hidden) for those ledger entries.
   */
  async remove(id: string): Promise<Card> {
    let card = await this.get(id);
    if (card.status !== 'FAILED') throw conflict('card_not_failed', '只能删除开卡失败的卡片');
    if (!card.settledAt) card = await this.settle(card);
    await this.db.prepare('UPDATE cards SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').run(nowIso(), nowIso(), id);
    return card;
  }

  freeze(id: string): Promise<Card> {
    return this.changeStatus(id, 'INACTIVE');
  }

  unfreeze(id: string): Promise<Card> {
    return this.changeStatus(id, 'ACTIVE');
  }

  /** Closes upstream, then refunds the unspent remainder to the wallet. */
  async close(id: string): Promise<Card> {
    const card = await this.get(id);
    if (card.status === 'CLOSED') return card.settledAt ? card : this.settle(card);
    return this.changeStatus(id, 'CLOSED');
  }

  private async changeStatus(id: string, status: 'ACTIVE' | 'INACTIVE' | 'CLOSED'): Promise<Card> {
    const card = await this.requireLive(id);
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
    const card = await this.requireLive(id);
    if (card.fundingMode !== 'PREFUNDED') throw conflict('not_prefunded', 'Only PREFUNDED cards can be topped up; WALLET cards spend the wallet directly');
    if (card.controls.singleUse) throw conflict('single_use_card', 'Single-use cards cannot be topped up');

    const newTotal = card.allocatedAmount + amount;
    const { max } = this.amountRange(card.productId && this.fees ? await this.fees.getProduct(card.productId) : null, 'regular');
    if (max > 0 && newTotal > max) {
      throw badRequest('amount_above_max', `卡内额度最多 ${fmt(max, card.currency)}，本次最多还能充值 ${fmt(Math.max(0, max - card.allocatedAmount), card.currency)}`);
    }
    const newControls: CardControls = {
      ...card.controls,
      limits: card.controls.limits.map((l) => (l.interval === 'ALL_TIME' ? { ...l, amount: newTotal } : l)),
    };
    return this.applyControls(card, newControls, newTotal);
  }

  /**
   * Admin: set a live card's limits, ignoring product amount ranges. undefined = unchanged.
   *   amount: the new ALL_TIME total. PREFUNDED: the funds on the card; the difference is reserved from
   *           (or released to) the user's wallet, and it cannot go below what was already spent or held.
   *           WALLET: the lifetime spend cap; null removes it.
   *   perTransactionLimit: null removes it (WALLET cards must keep one).
   */
  async adjustLimits(id: string, input: { amount?: number | null; perTransactionLimit?: number | null }): Promise<Card> {
    const card = await this.requireLive(id);
    for (const [k, v] of Object.entries(input)) {
      if (v === null || v === undefined) continue;
      assertMinorAmount(v, k);
      if (v === 0) throw badRequest('invalid_limit', `${k} must be > 0`);
    }
    const prefunded = card.fundingMode === 'PREFUNDED';
    const current = (interval: 'ALL_TIME' | 'PER_TRANSACTION') => card.controls.limits.find((l) => l.interval === interval)?.amount ?? null;
    const allTime = input.amount === undefined ? current('ALL_TIME') : input.amount;
    const perTx = input.perTransactionLimit === undefined ? current('PER_TRANSACTION') : input.perTransactionLimit;
    if (prefunded && allTime === null) throw badRequest('invalid_amount', '预存额度卡必须有卡内额度');
    if (!prefunded && perTx === null) throw badRequest('invalid_limit', '钱包扣款卡必须设置单笔限额');
    if (allTime !== null && perTx !== null && perTx > allTime) throw badRequest('invalid_limit', '单笔限额不能超过总额度');
    if (allTime === current('ALL_TIME') && perTx === current('PER_TRANSACTION')) return card;

    const nextAllocated = prefunded ? allTime! : 0;
    if (nextAllocated < card.allocatedAmount) {
      const remaining = await this.providers
        .get(card.provider)
        .getRemainingLimits(card.providerCardId!)
        .then((r) => r.limits.find((l) => l.interval === 'ALL_TIME')?.remaining);
      if (remaining === undefined) throw conflict('limits_unknown', '读不到这张卡的剩余额度，暂时不能调低');
      const used = card.allocatedAmount - Math.min(remaining, card.allocatedAmount);
      if (nextAllocated < used) {
        throw badRequest('amount_below_used', `这张卡已消费或冻结 ${fmt(used, card.currency)}，卡内额度不能低于这个金额`);
      }
    }
    const controls: CardControls = {
      ...card.controls,
      limits: [
        ...(allTime !== null ? [{ interval: 'ALL_TIME' as const, amount: allTime }] : []),
        ...(perTx !== null ? [{ interval: 'PER_TRANSACTION' as const, amount: perTx }] : []),
      ],
    };
    return this.applyControls(card, controls, nextAllocated);
  }

  /**
   * Push new controls upstream and keep the wallet in step with the card's funds (allocated amount).
   * Raising: reserve first, then update upstream; if upstream fails, reconcile against its actual limit
   * before rolling back. Lowering / limits only: update upstream first, then release the difference.
   */
  private async applyControls(card: Card, controls: CardControls, nextAllocated: number): Promise<Card> {
    const delta = nextAllocated - card.allocatedAmount;
    const save = (allocated: number, c: CardControls) =>
      this.db.prepare('UPDATE cards SET allocated_amount = ?, controls_json = ?, updated_at = ? WHERE id = ?').run(allocated, JSON.stringify(c), nowIso(), card.id);
    if (delta > 0) {
      await transaction(this.db, async () => {
        await this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_RESERVE', availableDelta: -delta, reservedDelta: delta, cardId: card.id });
        await save(nextAllocated, controls);
      });
    }
    const provider = this.providers.get(card.provider);
    const allTime = controls.limits.find((l) => l.interval === 'ALL_TIME')?.amount;
    let upstream: ProviderCard | undefined;
    try {
      upstream = await provider.updateCard(card.providerCardId!, { controls });
    } catch (err) {
      const applied = allTime === undefined ? false : await provider
        .getRemainingLimits(card.providerCardId!)
        .then((r) => r.limits.find((l) => l.interval === 'ALL_TIME')?.amount === allTime)
        .catch(() => undefined);
      if (applied === undefined && delta > 0) {
        // Can't tell: keep the money reserved (safe for the platform) and flag for reconciliation.
        this.log.error({ cardId: card.id, delta, err }, 'limit change outcome unknown; needs manual reconciliation');
        throw new AppError(503, 'upstream_pending', 'Limit change outcome unknown; funds held pending reconciliation');
      }
      if (applied !== true) {
        if (delta > 0) {
          await transaction(this.db, async () => {
            await this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_RELEASE', availableDelta: delta, reservedDelta: -delta, cardId: card.id });
            await save(card.allocatedAmount, card.controls);
          });
        }
        throw err instanceof ProviderError ? new AppError(424, 'upstream_rejected', err.message) : err;
      }
    }
    if (delta <= 0) {
      await transaction(this.db, async () => {
        if (delta < 0) await this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_RELEASE', availableDelta: -delta, reservedDelta: delta, cardId: card.id });
        await save(nextAllocated, controls);
      });
    }
    return upstream ? this.applyUpstream(await this.get(card.id), upstream) : await this.get(card.id);
  }

  /**
   * Full card details for display. Prefers the channel's hosted secure iframe (card data never reaches
   * this platform); falls back to raw PAN/CVV, which is never persisted or logged and must not be cached.
   */
  async detailsDisplay(id: string, opts: { lang?: string } = {}): Promise<CardDetailsDisplay> {
    const card = await this.requireLive(id);
    const provider = this.providers.get(card.provider);
    if (provider.createCardDetailsFrame) return { mode: 'iframe', ...(await provider.createCardDetailsFrame(card.providerCardId!, opts)) };
    return { mode: 'direct', ...(await provider.getSensitiveDetails(card.providerCardId!)) };
  }

  async remainingLimits(id: string) {
    const card = await this.get(id);
    if (!card.providerCardId) throw conflict('card_not_issued', 'Card was never issued upstream');
    return this.providers.get(card.provider).getRemainingLimits(card.providerCardId);
  }

  /** Webhook entry point. Returns false when the card is unknown locally. */
  async applyProviderStatus(provider: string, providerCardId: string, status: CardStatus): Promise<boolean> {
    const row = await this.db.prepare('SELECT * FROM cards WHERE provider = ? AND provider_card_id = ?').get(provider, providerCardId) as Row | undefined;
    if (!row) return false;
    await this.applyUpstream(toCard(row), { providerId: providerCardId, status, rawStatus: status });
    return true;
  }

  /** Upstream renewed the card (same id). Only the masked number can change on our side. */
  async applyReissue(provider: string, providerCardId: string, maskedPan?: string): Promise<boolean> {
    const res = await this.db
      .prepare('UPDATE cards SET masked_pan = COALESCE(?, masked_pan), updated_at = ? WHERE provider = ? AND provider_card_id = ?')
      .run(maskedPan ?? null, nowIso(), provider, providerCardId);
    return Number(res.changes) > 0;
  }

  // ---------------- internals ----------------

  private async requireLive(id: string): Promise<Card> {
    const card = await this.get(id);
    if (!card.providerCardId || card.status === 'CREATING') throw conflict('card_not_issued', 'Card is not issued yet');
    if (TERMINAL_CARD_STATUSES.has(card.status)) throw conflict('card_terminal', `Card is ${card.status}`);
    return card;
  }

  private async applyUpstream(card: Card, upstream: ProviderCard): Promise<Card> {
    // Terminal states are sticky: a late/out-of-order event must not resurrect a closed card.
    if (!TERMINAL_CARD_STATUSES.has(card.status)) {
      await this.db
        .prepare('UPDATE cards SET status = ?, raw_status = ?, masked_pan = COALESCE(?, masked_pan), updated_at = ? WHERE id = ?')
        .run(upstream.status, upstream.rawStatus, upstream.maskedPan ?? null, nowIso(), card.id);
    }
    const updated = await this.get(card.id);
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
      await this.db.prepare('UPDATE cards SET settled_at = ?, updated_at = ? WHERE id = ? AND settled_at IS NULL').run(nowIso(), nowIso(), card.id);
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

    await transaction(this.db, async () => {
      const fresh = await this.db.prepare('SELECT settled_at FROM cards WHERE id = ?').get(card.id) as { settled_at: string | null };
      if (fresh.settled_at) return;
      if (remaining > 0) {
        await this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_RELEASE', availableDelta: remaining, reservedDelta: -remaining, cardId: card.id });
      }
      if (spent > 0) {
        await this.wallet.apply({ userId: card.userId, currency: card.currency, type: 'CARD_SPEND', availableDelta: 0, reservedDelta: -spent, cardId: card.id });
      }
      await this.db.prepare('UPDATE cards SET settled_at = ?, updated_at = ? WHERE id = ?').run(nowIso(), nowIso(), card.id);
    });
    return this.get(card.id);
  }
}
