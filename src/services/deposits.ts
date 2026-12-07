// Wallet top-ups through a payment gateway.
//   create:  order row (CREATING) → gateway order → PENDING with pay address/link
//   The user enters the amount to credit; the order's `amount` is what they pay (credit + deposit
//   fee), and the fee is fixed on the order when it is placed.
//   notify:  verified PAID callback → order PAID + wallet credit (amount - fee), in one transaction
//   expiry:  EXPIRED callback, or lazily once expires_at has passed. A later verified PAID callback
//            still credits an EXPIRED order: the money arrived, the user must get it.
// The wallet reference is `deposit:<orderId>`, so any replay credits at most once.

import { randomUUID } from 'node:crypto';
import { nowIso, transaction, type Db } from '../db/database.ts';
import { AppError, notFound } from '../errors.ts';
import { PaymentGatewayError, type PaymentGateway } from '../payments/types.ts';
import type { FeeService } from './fees.ts';
import type { DepositResult, WalletService } from './wallet.ts';

export type DepositStatus = 'CREATING' | 'PENDING' | 'PAID' | 'EXPIRED' | 'FAILED';

export interface DepositOrder {
  id: string;
  userId: string;
  gateway: string;
  currency: string;
  /** What the user pays (gross). */
  amount: number;
  /** Deposit fee fixed when the order was placed; null for legacy orders (computed when credited). */
  fee: number | null;
  /** amount - fee: what lands in the wallet (null for legacy orders). */
  creditAmount: number | null;
  status: DepositStatus;
  providerTradeId: string | null;
  payUrl: string | null;
  payAddress: string | null;
  payAmount: string | null;
  payMethod: string | null;
  txId: string | null;
  failureReason: string | null;
  expiresAt: string | null;
  paidAt: string | null;
  paidBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  user_id: string;
  gateway: string;
  currency: string;
  amount: number;
  fee: number | null;
  status: DepositStatus;
  provider_trade_id: string | null;
  pay_url: string | null;
  pay_address: string | null;
  pay_amount: string | null;
  pay_method: string | null;
  tx_id: string | null;
  failure_reason: string | null;
  expires_at: string | null;
  paid_at: string | null;
  paid_by: string | null;
  created_at: string;
  updated_at: string;
}

const toOrder = (r: Row): DepositOrder => ({
  id: r.id, userId: r.user_id, gateway: r.gateway, currency: r.currency, amount: Number(r.amount),
  fee: r.fee === null ? null : Number(r.fee), creditAmount: r.fee === null ? null : Number(r.amount) - Number(r.fee), status: r.status,
  providerTradeId: r.provider_trade_id, payUrl: r.pay_url, payAddress: r.pay_address, payAmount: r.pay_amount,
  payMethod: r.pay_method, txId: r.tx_id, failureReason: r.failure_reason, expiresAt: r.expires_at, paidAt: r.paid_at,
  paidBy: r.paid_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

/** Max open (unpaid, unexpired) orders per user. */
const MAX_OPEN_ORDERS = 5;

export interface DepositServiceOptions {
  /** In priority order; the first enabled one takes new orders. */
  gateways: PaymentGateway[];
  publicBaseUrl: string;
  appName: string;
  fees?: FeeService;
  /** Wallet currencies the platform offers for top-up; intersected with what the gateway supports. */
  currencies?: () => readonly string[];
  logger?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
}

export class DepositService {
  private readonly db: Db;
  private readonly wallet: WalletService;
  private readonly gateways: PaymentGateway[];
  private readonly publicBaseUrl: string;
  private readonly appName: string;
  private readonly fees: FeeService | undefined;
  private readonly allowed: (() => readonly string[]) | undefined;
  private readonly log: NonNullable<DepositServiceOptions['logger']>;

  constructor(db: Db, wallet: WalletService, opts: DepositServiceOptions) {
    this.db = db;
    this.wallet = wallet;
    this.gateways = opts.gateways;
    this.publicBaseUrl = opts.publicBaseUrl;
    this.appName = opts.appName;
    this.fees = opts.fees;
    this.allowed = opts.currencies;
    this.log = opts.logger ?? { info: () => {}, warn: () => {} };
  }

  gateway(name: string): PaymentGateway {
    const g = this.gateways.find((x) => x.name === name);
    if (!g) throw notFound('Payment gateway');
    return g;
  }

  /** The gateway that takes new orders right now, if any. */
  active(): PaymentGateway | undefined {
    return this.gateways.find((g) => g.enabled());
  }

  /** What the user-facing top-up form needs. */
  options(): { available: boolean; gateway: string | null; label: string | null; currencies: string[]; minAmount: number; maxAmount: number } {
    const g = this.active();
    const off = { available: false, gateway: null, label: null, currencies: [], minAmount: 0, maxAmount: 0 };
    if (!g) return off;
    const lim = g.limits();
    const allowed = this.allowed?.();
    const currencies = allowed ? allowed.filter((c) => lim.currencies.includes(c)) : lim.currencies;
    if (!currencies.length) return { ...off, gateway: g.name, label: g.label };
    return { available: true, gateway: g.name, label: g.label, ...lim, currencies };
  }

  /** For the admin console: the configured top-up currencies and what the active gateway can take. */
  currencySupport(): { configured: string[]; gateway: string | null; gatewaySupports: string[] } {
    const g = this.active();
    return { configured: [...(this.allowed?.() ?? [])], gateway: g?.name ?? null, gatewaySupports: g ? [...g.limits().currencies] : [] };
  }

  notifyUrl(gateway: string): string {
    return `${this.publicBaseUrl}/payments/${gateway}/notify`;
  }

  /** Price a top-up: `credit` is what should land in the wallet, `amount` what the user pays. */
  quote(userId: string, currency: string, credit: number): { credit: number; fee: number; amount: number } {
    const { gross, fee } = this.fees?.depositQuote(userId, currency.toUpperCase(), credit) ?? { gross: credit, fee: 0 };
    return { credit, fee, amount: gross };
  }

  /** `credit` is the amount to land in the wallet; the order is for credit + deposit fee. */
  async create(userId: string, currency: string, credit: number): Promise<DepositOrder> {
    const g = this.active();
    if (!g) throw new AppError(503, 'deposit_unavailable', '充值暂未开放');
    const cur = currency.toUpperCase();
    const lim = this.options();
    if (!lim.currencies.includes(cur)) throw new AppError(400, 'currency_unsupported', `暂不支持 ${cur} 充值`);
    if (!Number.isSafeInteger(credit) || credit < lim.minAmount || credit > lim.maxAmount) {
      throw new AppError(400, 'amount_out_of_range', '到账金额超出允许范围');
    }
    const { amount, fee } = this.quote(userId, cur, credit);

    const id = randomUUID();
    const now = nowIso();
    transaction(this.db, () => {
      this.expireStale(userId);
      const open = Number(
        (this.db.prepare(`SELECT COUNT(*) AS n FROM deposit_orders WHERE user_id = ? AND status IN ('CREATING', 'PENDING')`).get(userId) as { n: number }).n,
      );
      if (open >= MAX_OPEN_ORDERS) throw new AppError(429, 'too_many_open_orders', '未完成的充值订单太多，请先完成或等待过期');
      this.db
        .prepare(`INSERT INTO deposit_orders (id, user_id, gateway, currency, amount, fee, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'CREATING', ?, ?)`)
        .run(id, userId, g.name, cur, amount, fee, now, now);
    });

    try {
      const p = await g.createPayment({
        orderId: id,
        currency: cur,
        amount,
        notifyUrl: this.notifyUrl(g.name),
        redirectUrl: `${this.publicBaseUrl}/#/deposits/${id}`,
        description: `${this.appName} 钱包充值`,
      });
      this.db
        .prepare(
          `UPDATE deposit_orders SET status = 'PENDING', provider_trade_id = ?, pay_url = ?, pay_address = ?, pay_amount = ?, pay_method = ?,
                  expires_at = ?, updated_at = ? WHERE id = ? AND status = 'CREATING'`,
        )
        .run(p.providerTradeId, p.payUrl, p.payAddress, p.payAmount, p.payMethod, p.expiresAt, nowIso(), id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.db.prepare(`UPDATE deposit_orders SET status = 'FAILED', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'CREATING'`).run(reason.slice(0, 500), nowIso(), id);
      if (err instanceof PaymentGatewayError) throw new AppError(err.retryable ? 503 : 502, 'gateway_error', err.message);
      throw err;
    }
    return this.get(id);
  }

  get(id: string): DepositOrder {
    const row = this.db.prepare('SELECT * FROM deposit_orders WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('Deposit order');
    if (isStale(row)) {
      this.expireOne(row.id);
      return this.get(id);
    }
    return toOrder(row);
  }

  listByUser(userId: string, limit = 50): DepositOrder[] {
    this.expireStale(userId);
    return (this.db.prepare('SELECT * FROM deposit_orders WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(userId, limit) as unknown as Row[]).map(toOrder);
  }

  list(filter: { status?: string; q?: string; limit?: number; offset?: number } = {}): { items: Array<DepositOrder & { userEmail: string }>; total: number } {
    this.expireStale();
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.status) {
      where.push('d.status = ?');
      args.push(filter.status);
    }
    if (filter.q) {
      where.push('(u.email LIKE ? OR d.id = ? OR d.provider_trade_id = ? OR d.tx_id = ?)');
      args.push(`%${filter.q.toLowerCase()}%`, filter.q, filter.q, filter.q);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM deposit_orders d JOIN users u ON u.id = d.user_id ${w}`).get(...args) as { n: number }).n);
    const rows = this.db
      .prepare(`SELECT d.*, u.email AS user_email FROM deposit_orders d JOIN users u ON u.id = d.user_id ${w} ORDER BY d.created_at DESC, d.rowid DESC LIMIT ? OFFSET ?`)
      .all(...args, filter.limit ?? 50, filter.offset ?? 0) as unknown as Array<Row & { user_email: string }>;
    return { items: rows.map((r) => ({ ...toOrder(r), userEmail: r.user_email })), total };
  }

  /** Gateway callback. Returns the body to acknowledge with. Throws on bad signature / mismatching data. */
  handleNotification(gatewayName: string, rawBody: string): string {
    const g = this.gateway(gatewayName);
    const n = g.parseNotification(rawBody, (orderId) => {
      const row = this.db.prepare('SELECT currency FROM deposit_orders WHERE id = ?').get(orderId) as { currency: string } | undefined;
      return row?.currency;
    });
    const row = this.db.prepare('SELECT * FROM deposit_orders WHERE id = ?').get(n.orderId) as Row | undefined;
    if (!row || row.gateway !== g.name) throw new AppError(404, 'order_not_found', 'Unknown deposit order');
    if (row.provider_trade_id && n.providerTradeId && row.provider_trade_id !== n.providerTradeId) {
      throw new AppError(409, 'trade_mismatch', 'trade_id does not match the order');
    }

    if (n.status === 'PAID') {
      if (n.amount !== null && n.amount !== Number(row.amount)) {
        // Never credit a different amount than the order: leave it for an admin to look at.
        this.log.warn({ orderId: row.id, expected: row.amount, got: n.amount }, 'deposit callback amount mismatch');
        throw new AppError(409, 'amount_mismatch', 'Paid amount does not match the order');
      }
      this.markPaid(row.id, { txId: n.txId, payAmount: n.payAmount, paidBy: 'gateway' });
      this.log.info({ orderId: row.id, txId: n.txId }, 'deposit paid');
    } else if (n.status === 'EXPIRED') {
      this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status IN ('CREATING', 'PENDING')`).run(nowIso(), row.id);
    }
    return g.ackBody;
  }

  /**
   * Credit the order (idempotent). Used by the verified gateway callback, the dev simulator, and
   * admins confirming a payment manually (paidBy = admin id).
   */
  markPaid(id: string, info: { txId?: string | null; payAmount?: string | null; paidBy: string }): { order: DepositOrder; deposit: DepositResult } {
    const deposit = transaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM deposit_orders WHERE id = ?').get(id) as Row | undefined;
      if (!row) throw notFound('Deposit order');
      // Any non-PAID state (even FAILED: e.g. our create call timed out after the gateway accepted it)
      // is credited — a verified callback means the money arrived.
      if (row.status !== 'PAID') {
        this.db
          .prepare(`UPDATE deposit_orders SET status = 'PAID', tx_id = COALESCE(?, tx_id), pay_amount = COALESCE(?, pay_amount), paid_at = ?, paid_by = ?, updated_at = ? WHERE id = ?`)
          .run(info.txId ?? null, info.payAmount ?? null, nowIso(), info.paidBy, nowIso(), id);
      }
      return this.wallet.depositInTransaction(row.user_id, row.currency, Number(row.amount), `deposit:${row.id}`, row.fee === null ? undefined : Number(row.fee));
    });
    return { order: this.get(id), deposit };
  }

  private expireStale(userId?: string): void {
    const now = nowIso();
    if (userId) {
      this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE user_id = ? AND status = 'PENDING' AND expires_at IS NOT NULL AND expires_at < ?`).run(now, userId, graceCutoff());
    } else {
      this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE status = 'PENDING' AND expires_at IS NOT NULL AND expires_at < ?`).run(now, graceCutoff());
    }
  }

  private expireOne(id: string): void {
    this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status = 'PENDING'`).run(nowIso(), id);
  }
}

/** A minute of slack so a payment confirmed right at the deadline isn't shown as expired first. */
const graceCutoff = () => new Date(Date.now() - 60_000).toISOString();
const isStale = (r: Row) => r.status === 'PENDING' && r.expires_at !== null && r.expires_at < graceCutoff();
