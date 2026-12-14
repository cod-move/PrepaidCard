// Referrers (上级 / 分佣者) and one-level commission.
//   Binding: a user gets a referrer the first time they issue a card with a coupon that carries one
//            (an admin can also set or clear it). An existing referrer is never replaced by a coupon.
//   Commission: every FEE a referred user pays (issue, deposit, fx) gives their referrer
//            floor(fee × the referrer's commission rate) into the referrer's wallet, in the same
//            transaction. A FEE_REFUND claws back the matching share of what was paid on that card.

import { randomUUID } from 'node:crypto';
import { nowIso, type Db } from '../db/database.ts';
import { AppError, notFound } from '../errors.ts';
import type { FeeEntry, WalletService } from './wallet.ts';

export interface ReferralInfo {
  referrer: { id: string; email: string } | null;
  referredAt: string | null;
  /** Commission rate this user earns on their referrals' fees; null = not a referrer. */
  commissionBps: number | null;
  referrals: number;
  /** Commission earned per currency (net of claw-backs). */
  earned: Array<{ currency: string; amount: number }>;
}

interface UserRefRow {
  referrer_id: string | null;
  referred_at: string | null;
  commission_bps: number | null;
}

export class ReferralService {
  private readonly db: Db;
  private readonly wallet: WalletService;

  constructor(db: Db, wallet: WalletService) {
    this.db = db;
    this.wallet = wallet;
    wallet.feeListener = (e) => this.onFee(e);
  }

  /**
   * Bind a referrer to a user who has none (inside the caller's transaction). Returns false when the
   * user already has one, would refer themselves, or the two would refer each other.
   */
  async bind(userId: string, referrerId: string, couponId: string | null): Promise<boolean> {
    if (userId === referrerId) return false;
    const me = await this.row(userId);
    if (me.referrer_id) return false;
    if ((await this.row(referrerId)).referrer_id === userId) return false;
    await this.db
      .prepare('UPDATE users SET referrer_id = ?, referred_at = ?, referred_coupon_id = ? WHERE id = ? AND referrer_id IS NULL')
      .run(referrerId, nowIso(), couponId, userId);
    return true;
  }

  /** Admin: set (or clear with null) a user's referrer. Only affects fees paid from now on. */
  async setReferrer(userId: string, referrerId: string | null): Promise<void> {
    await this.row(userId);
    if (referrerId) {
      if (referrerId === userId) throw new AppError(400, 'self_referral', '不能把用户设为自己的上级');
      if ((await this.row(referrerId)).referrer_id === userId) throw new AppError(400, 'referral_cycle', '对方是该用户的下级，不能互为上级');
    }
    await this.db.prepare('UPDATE users SET referrer_id = ?, referred_at = ?, referred_coupon_id = NULL WHERE id = ?').run(referrerId, referrerId ? nowIso() : null, userId);
  }

  /** Admin: this user's commission rate on their referrals' fees (null = not a referrer). */
  async setCommissionRate(userId: string, bps: number | null): Promise<void> {
    await this.row(userId);
    if (bps !== null && !(Number.isInteger(bps) && bps >= 0 && bps <= 10_000)) throw new AppError(400, 'invalid_rate', '分佣比例需在 0–100% 之间');
    await this.db.prepare('UPDATE users SET commission_bps = ? WHERE id = ?').run(bps, userId);
  }

  async info(userId: string): Promise<ReferralInfo> {
    const r = await this.row(userId);
    const referrer = r.referrer_id
      ? (await this.db.prepare('SELECT id, email FROM users WHERE id = ?').get(r.referrer_id) as { id: string; email: string } | undefined) ?? null
      : null;
    return {
      referrer,
      referredAt: r.referred_at,
      commissionBps: r.commission_bps ?? null,
      referrals: Number((await this.db.prepare('SELECT COUNT(*) AS n FROM users WHERE referrer_id = ?').get(userId) as { n: number }).n),
      earned: await this.earned(userId),
    };
  }

  /** The referrer's referred users, newest first, with the commission each brought in. */
  async referralsOf(referrerId: string, limit = 100) {
    return (await this.db
      .prepare(
        `SELECT u.id, u.email, u.referred_at AS "referredAt",
                COALESCE((SELECT json_agg(json_build_object('currency', currency, 'amount', total) ORDER BY currency)::text FROM
                   (SELECT currency, SUM(amount) AS total FROM commissions WHERE referrer_id = ? AND user_id = u.id GROUP BY currency) t), '[]') AS earned
         FROM users u WHERE u.referrer_id = ? ORDER BY u.referred_at DESC LIMIT ?`,
      )
      .all(referrerId, referrerId, limit) as Array<{ id: string; email: string; referredAt: string; earned: string }>)
      .map((r) => ({ ...r, earned: JSON.parse(r.earned) as Array<{ currency: string; amount: number }> }));
  }

  commissionsOf(referrerId: string, limit = 50) {
    return this.db
      .prepare(
        `SELECT c.id, c.user_id AS "userId", u.email AS "userEmail", c.currency, c.kind, c.fee_amount AS "feeAmount", c.rate_bps AS "rateBps",
                c.amount, c.card_id AS "cardId", c.created_at AS "createdAt"
         FROM commissions c JOIN users u ON u.id = c.user_id WHERE c.referrer_id = ? ORDER BY c.created_at DESC, c.seq DESC LIMIT ?`,
      )
      .all(referrerId, limit);
  }

  private async earned(referrerId: string): Promise<Array<{ currency: string; amount: number }>> {
    return (await this.db
      .prepare('SELECT currency, SUM(amount) AS amount FROM commissions WHERE referrer_id = ? GROUP BY currency ORDER BY currency')
      .all(referrerId) as Array<{ currency: string; amount: number }>).map((r) => ({ currency: r.currency, amount: Number(r.amount) }));
  }

  private async row(userId: string): Promise<UserRefRow> {
    const r = await this.db.prepare('SELECT referrer_id, referred_at, commission_bps FROM users WHERE id = ?').get(userId) as UserRefRow | undefined;
    if (!r) throw notFound('User');
    return r;
  }

  /** Runs inside the transaction that wrote the fee entry. */
  private async onFee(e: FeeEntry): Promise<void> {
    const referrerId = (await this.row(e.userId)).referrer_id;
    if (!referrerId) return;
    const kind = e.note ?? 'other';
    // Fee entries debit (FEE) or credit (FEE_REFUND) the user; the total across buckets is the fee.
    const delta = e.availableDelta + (e.reservedDelta ?? 0) + (e.heldDelta ?? 0);
    let rate: number;
    let amount: number;
    if (e.type === 'FEE') {
      rate = (await this.row(referrerId)).commission_bps ?? 0;
      amount = Math.floor((-delta * rate) / 10_000);
    } else {
      // Claw back what was paid on the same card for this kind of fee, at the rate it was paid at.
      if (!e.cardId) return;
      const paid = await this.db
        .prepare('SELECT rate_bps, amount FROM commissions WHERE referrer_id = ? AND user_id = ? AND card_id = ? AND kind = ? AND amount > 0 ORDER BY created_at LIMIT 1')
        .get(referrerId, e.userId, e.cardId, kind) as { rate_bps: number; amount: number } | undefined;
      if (!paid) return;
      const net = Number((await this.db
        .prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM commissions WHERE referrer_id = ? AND user_id = ? AND card_id = ? AND kind = ?')
        .get(referrerId, e.userId, e.cardId, kind) as { n: number }).n);
      rate = Number(paid.rate_bps);
      amount = -Math.min(net, Math.floor((delta * rate) / 10_000));
    }
    if (amount === 0) return;
    await this.wallet.apply({
      userId: referrerId, currency: e.currency, type: 'COMMISSION', availableDelta: amount, cardId: e.cardId,
      reference: `commission:${e.entryId}`, note: kind, allowOverdraft: amount < 0,
    });
    await this.db
      .prepare(
        `INSERT INTO commissions (id, referrer_id, user_id, currency, kind, fee_entry_id, fee_amount, rate_bps, amount, card_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), referrerId, e.userId, e.currency, kind, e.entryId, -delta, rate, amount, e.cardId ?? null, nowIso());
  }
}
