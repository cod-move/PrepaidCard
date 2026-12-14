// Card-issue coupons (开卡券): promo codes that lower the issue fee. One code serves many users, with a
// total and a per-user limit. A coupon may carry a referrer: using it binds the user to that referrer
// (see ReferralService), which is how promoters hand out their own codes.

import { randomUUID } from 'node:crypto';
import { nowIso, type Db } from '../db/database.ts';
import { AppError, conflict, notFound } from '../errors.ts';

export const DISCOUNT_TYPES = ['FREE', 'FIXED', 'PERCENT'] as const;
export type DiscountType = (typeof DISCOUNT_TYPES)[number];

export interface Coupon {
  id: string;
  code: string;
  name: string;
  discountType: DiscountType;
  /** FIXED: minor units of `currency`. */
  amount: number;
  /** PERCENT: 10000 = 100%. */
  percentBps: number;
  /** FIXED: the currency of `amount`; otherwise an optional restriction. */
  currency: string | null;
  productId: string | null;
  /** All users together; 0 = unlimited. */
  maxUses: number;
  /** 0 = unlimited. */
  perUserLimit: number;
  startsAt: string | null;
  expiresAt: string | null;
  enabled: boolean;
  referrerId: string | null;
  note: string | null;
  /** Uses that count (cards that failed to issue give theirs back). */
  used: number;
  createdAt: string;
  updatedAt: string;
}

export interface CouponInput {
  code: string;
  name: string;
  discountType: DiscountType;
  amount?: number;
  percentBps?: number;
  currency?: string | null;
  productId?: string | null;
  maxUses?: number;
  perUserLimit?: number;
  startsAt?: string | null;
  expiresAt?: string | null;
  enabled?: boolean;
  referrerId?: string | null;
  note?: string | null;
}

interface Row {
  id: string;
  code: string;
  name: string;
  discount_type: DiscountType;
  amount: number;
  percent_bps: number;
  currency: string | null;
  product_id: string | null;
  max_uses: number;
  per_user_limit: number;
  starts_at: string | null;
  expires_at: string | null;
  enabled: number;
  referrer_id: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
  used?: number;
}

const toCoupon = (r: Row): Coupon => ({
  id: r.id,
  code: r.code,
  name: r.name,
  discountType: r.discount_type,
  amount: Number(r.amount),
  percentBps: Number(r.percent_bps),
  currency: r.currency,
  productId: r.product_id,
  maxUses: Number(r.max_uses),
  perUserLimit: Number(r.per_user_limit),
  startsAt: r.starts_at,
  expiresAt: r.expires_at,
  enabled: Boolean(r.enabled),
  referrerId: r.referrer_id,
  note: r.note,
  used: Number(r.used ?? 0),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** What a coupon does for one card. */
export interface CouponQuote {
  coupon: Coupon;
  /** Issue fee before the coupon. */
  feeBefore: number;
  discount: number;
}

export const normalizeCode = (code: string) => code.trim().toUpperCase();
export const COUPON_CODE = /^[A-Z0-9_-]{3,32}$/;

const USED_SQL = `(SELECT COUNT(*) FROM coupon_redemptions r WHERE r.coupon_id = c.id AND r.released_at IS NULL)`;
const bad = (code: string, message: string) => new AppError(400, code, message);

export class CouponService {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async list(): Promise<Coupon[]> {
    return (await this.db.prepare(`SELECT c.*, ${USED_SQL} AS used FROM coupons c ORDER BY c.created_at DESC`).all() as unknown as Row[]).map(toCoupon);
  }

  async get(id: string): Promise<Coupon> {
    const row = await this.db.prepare(`SELECT c.*, ${USED_SQL} AS used FROM coupons c WHERE c.id = ?`).get(id) as Row | undefined;
    if (!row) throw notFound('Coupon');
    return toCoupon(row);
  }

  async findByCode(code: string): Promise<Coupon | undefined> {
    const row = await this.db.prepare(`SELECT c.*, ${USED_SQL} AS used FROM coupons c WHERE c.code = ?`).get(normalizeCode(code)) as Row | undefined;
    return row ? toCoupon(row) : undefined;
  }

  /** Create (no id) or update a coupon. Fields left undefined on update keep their value. */
  async save(input: CouponInput, id?: string): Promise<Coupon> {
    const cur = id ? await this.get(id) : undefined;
    const pick = <K extends keyof CouponInput>(k: K, fallback: CouponInput[K]): CouponInput[K] => (input[k] !== undefined ? input[k] : fallback);
    const code = normalizeCode(input.code);
    if (!COUPON_CODE.test(code)) throw bad('invalid_coupon_code', '券码只能用字母、数字、- 和 _，3–32 位');
    const discountType = input.discountType;
    const amount = discountType === 'FIXED' ? Number(pick('amount', cur?.amount ?? 0)) : 0;
    const percentBps = discountType === 'PERCENT' ? Number(pick('percentBps', cur?.percentBps ?? 0)) : 0;
    const currency = (pick('currency', cur?.currency ?? null) as string | null)?.toUpperCase() || null;
    if (discountType === 'FIXED' && (!(amount > 0) || !currency)) throw bad('invalid_coupon', '固定金额券需要填写抵扣金额和币种');
    if (discountType === 'PERCENT' && !(percentBps > 0 && percentBps <= 10_000)) throw bad('invalid_coupon', '折扣比例需在 0–100% 之间');
    const startsAt = pick('startsAt', cur?.startsAt ?? null) ?? null;
    const expiresAt = pick('expiresAt', cur?.expiresAt ?? null) ?? null;
    if (startsAt && expiresAt && startsAt >= expiresAt) throw bad('invalid_coupon', '结束时间要晚于开始时间');
    const other = await this.db.prepare('SELECT id FROM coupons WHERE code = ?').get(code) as { id: string } | undefined;
    if (other && other.id !== id) throw conflict('coupon_exists', `券码 ${code} 已存在`);
    const now = nowIso();
    const values = [
      code, input.name.trim(), discountType, amount, percentBps, currency,
      pick('productId', cur?.productId ?? null) ?? null,
      Number(pick('maxUses', cur?.maxUses ?? 0)), Number(pick('perUserLimit', cur?.perUserLimit ?? 1)),
      startsAt, expiresAt, pick('enabled', cur?.enabled ?? true) ? 1 : 0,
      pick('referrerId', cur?.referrerId ?? null) ?? null, (pick('note', cur?.note ?? null) as string | null)?.trim() || null,
    ];
    if (cur) {
      await this.db
        .prepare(
          `UPDATE coupons SET code = ?, name = ?, discount_type = ?, amount = ?, percent_bps = ?, currency = ?, product_id = ?, max_uses = ?,
             per_user_limit = ?, starts_at = ?, expires_at = ?, enabled = ?, referrer_id = ?, note = ?, updated_at = ? WHERE id = ?`,
        )
        .run(...values, now, cur.id);
      return this.get(cur.id);
    }
    const newId = randomUUID();
    await this.db
      .prepare(
        `INSERT INTO coupons (code, name, discount_type, amount, percent_bps, currency, product_id, max_uses, per_user_limit, starts_at,
           expires_at, enabled, referrer_id, note, created_at, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...values, now, now, newId);
    return this.get(newId);
  }

  async setEnabled(id: string, enabled: boolean): Promise<Coupon> {
    await this.get(id);
    await this.db.prepare('UPDATE coupons SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, nowIso(), id);
    return this.get(id);
  }

  /**
   * Check a code for one card and work out the discount on its issue fee. Throws a user-facing 400
   * when the coupon does not apply. A coupon still applies when the fee is 0 (it may bind a referrer).
   */
  async quote(userId: string, code: string, ctx: { currency: string; productId: string | null; fee: number }): Promise<CouponQuote> {
    const c = await this.findByCode(code);
    if (!c) throw bad('coupon_not_found', '券码无效');
    if (!c.enabled) throw bad('coupon_disabled', '这张券已停用');
    const now = nowIso();
    if (c.startsAt && now < c.startsAt) throw bad('coupon_not_started', '这张券还没到可用时间');
    if (c.expiresAt && now >= c.expiresAt) throw bad('coupon_expired', '这张券已过期');
    if (c.currency && c.currency !== ctx.currency.toUpperCase()) throw bad('coupon_currency', `这张券只能用于 ${c.currency} 卡`);
    if (c.productId && c.productId !== ctx.productId) throw bad('coupon_product', '这张券不能用于这个卡产品');
    if (c.maxUses > 0 && c.used >= c.maxUses) throw bad('coupon_used_up', '这张券已经被领完了');
    if (c.perUserLimit > 0 && await this.usedBy(c.id, userId) >= c.perUserLimit) {
      throw bad('coupon_user_limit', c.perUserLimit === 1 ? '你已经用过这张券了' : `每人最多使用 ${c.perUserLimit} 次`);
    }
    const discount =
      c.discountType === 'FREE' ? ctx.fee
        : c.discountType === 'FIXED' ? Math.min(c.amount, ctx.fee)
          : Math.floor((ctx.fee * c.percentBps) / 10_000);
    return { coupon: c, feeBefore: ctx.fee, discount: Math.max(0, Math.min(discount, ctx.fee)) };
  }

  /** Record the use for a card. MUST run inside the issuing transaction, after quote() (limits re-checked). */
  async redeem(userId: string, cardId: string, currency: string, q: CouponQuote): Promise<void> {
    const fresh = await this.get(q.coupon.id);
    if (fresh.maxUses > 0 && fresh.used >= fresh.maxUses) throw bad('coupon_used_up', '这张券已经被领完了');
    if (fresh.perUserLimit > 0 && await this.usedBy(fresh.id, userId) >= fresh.perUserLimit) throw bad('coupon_user_limit', '你已经用过这张券了');
    await this.db
      .prepare('INSERT INTO coupon_redemptions (id, coupon_id, user_id, card_id, currency, fee_before, discount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), fresh.id, userId, cardId, currency, q.feeBefore, q.discount, nowIso());
  }

  /** The card failed to issue: give the use back. */
  async release(cardId: string): Promise<void> {
    await this.db.prepare('UPDATE coupon_redemptions SET released_at = ? WHERE card_id = ? AND released_at IS NULL').run(nowIso(), cardId);
  }

  redemptions(couponId: string, limit = 100) {
    return this.db
      .prepare(
        `SELECT r.id, r.user_id AS "userId", u.email AS "userEmail", r.card_id AS "cardId", r.currency, r.fee_before AS "feeBefore", r.discount,
                r.released_at AS "releasedAt", r.created_at AS "createdAt"
         FROM coupon_redemptions r JOIN users u ON u.id = r.user_id WHERE r.coupon_id = ? ORDER BY r.created_at DESC LIMIT ?`,
      )
      .all(couponId, limit);
  }

  private async usedBy(couponId: string, userId: string): Promise<number> {
    return Number((await this.db.prepare('SELECT COUNT(*) AS n FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ? AND released_at IS NULL').get(couponId, userId) as { n: number }).n);
  }
}
