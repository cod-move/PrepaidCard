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

/** One way to pay that users can pick: a gateway, or one of its sub-methods (e.g. EPay → Alipay). */
export interface DepositMethod {
  /** "gateway" or "gateway:method". */
  id: string;
  gateway: string;
  method: string | null;
  label: string;
  /** Wallet currencies this method can top up (platform setting ∩ gateway). */
  currencies: string[];
  minAmount: number;
  maxAmount: number;
  /** Set when the payer pays in another currency (EPay: CNY at a fixed rate per wallet currency). */
  pay?: { currency: string; rates: Record<string, string> };
}

/** Max open (unpaid, unexpired) orders per user. */
const MAX_OPEN_ORDERS = 5;

export interface DepositServiceOptions {
  /** In priority order; the first enabled one takes new orders. */
  gateways: PaymentGateway[];
  publicBaseUrl: string;
  /** Site name in the payment description (may change at runtime). */
  appName: string | (() => string);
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
  private readonly appName: () => string;
  private readonly fees: FeeService | undefined;
  private readonly allowed: (() => readonly string[]) | undefined;
  private readonly log: NonNullable<DepositServiceOptions['logger']>;

  constructor(db: Db, wallet: WalletService, opts: DepositServiceOptions) {
    this.db = db;
    this.wallet = wallet;
    this.gateways = opts.gateways;
    this.publicBaseUrl = opts.publicBaseUrl;
    const name = opts.appName;
    this.appName = typeof name === 'function' ? name : () => name;
    this.fees = opts.fees;
    this.allowed = opts.currencies;
    this.log = opts.logger ?? { info: () => {}, warn: () => {} };
  }

  gateway(name: string): PaymentGateway {
    const g = this.gateways.find((x) => x.name === name);
    if (!g) throw notFound('Payment gateway');
    return g;
  }

  /**
   * Gateways taking new orders, in registration order. The mock (dev) gateway only stands in when no
   * real one is on.
   */
  enabledGateways(): PaymentGateway[] {
    const on = this.gateways.filter((g) => g.enabled());
    const real = on.filter((g) => g.name !== 'mock');
    return real.length ? real : on;
  }

  /** The first gateway taking orders, if any. */
  active(): PaymentGateway | undefined {
    return this.enabledGateways()[0];
  }

  /** Every way users can pay right now, in order. */
  methods(): DepositMethod[] {
    const allowed = this.allowed?.();
    return this.enabledGateways().flatMap((g) => {
      const lim = g.limits();
      const currencies = allowed ? allowed.filter((c) => lim.currencies.includes(c)) : lim.currencies;
      if (!currencies.length) return [];
      const subs = g.methods?.() ?? [{ id: '', label: g.label }];
      const pay = g.payCurrency?.();
      return subs.map((m) => ({
        id: m.id ? `${g.name}:${m.id}` : g.name,
        gateway: g.name,
        method: m.id || null,
        label: m.label,
        currencies,
        minAmount: lim.minAmount,
        maxAmount: lim.maxAmount,
        ...(pay ? { pay } : {}),
      }));
    });
  }

  /** What the user-facing top-up form needs. The top-level fields describe the first method. */
  options(): { available: boolean; gateway: string | null; label: string | null; currencies: string[]; minAmount: number; maxAmount: number; methods: DepositMethod[] } {
    const methods = this.methods();
    const first = methods[0];
    if (!first) {
      const g = this.active();
      return { available: false, gateway: g?.name ?? null, label: g?.label ?? null, currencies: [], minAmount: 0, maxAmount: 0, methods };
    }
    const currencies = [...new Set(methods.flatMap((m) => m.currencies))];
    return { available: true, gateway: first.gateway, label: first.label, currencies, minAmount: first.minAmount, maxAmount: first.maxAmount, methods };
  }

  /** For the admin console: the configured top-up currencies and what the enabled gateways can take. */
  currencySupport(): { configured: string[]; gateway: string | null; gatewaySupports: string[]; gateways: Array<{ name: string; label: string; currencies: string[] }> } {
    const on = this.enabledGateways();
    const gateways = on.map((g) => ({ name: g.name, label: g.label, currencies: [...g.limits().currencies] }));
    return {
      configured: [...(this.allowed?.() ?? [])],
      gateway: on[0]?.name ?? null,
      gatewaySupports: [...new Set(gateways.flatMap((g) => g.currencies))],
      gateways,
    };
  }

  /** Where the payer's browser comes back to (then sent on to the order page). */
  returnUrl(gateway: string, orderId: string): string {
    return `${this.publicBaseUrl}/payments/${gateway}/return/${orderId}`;
  }

  /**
   * The payer came back from the gateway. Gateways that sign the return parameters (EPay) get them
   * processed like a callback, so a lost notification does not leave a paid order pending. Never throws.
   */
  async handleReturn(gatewayName: string, orderId: string, query: string): Promise<string> {
    if (query) {
      try {
        await this.handleNotification(gatewayName, query);
      } catch (err) {
        this.log.warn({ orderId, gateway: gatewayName, err: err instanceof Error ? err.message : String(err) }, 'deposit return not applied');
      }
    }
    return `/#/deposits/${encodeURIComponent(orderId)}`;
  }

  notifyUrl(gateway: string): string {
    return `${this.publicBaseUrl}/payments/${gateway}/notify`;
  }

  /** Price a top-up: `credit` is what should land in the wallet, `amount` what the user pays. */
  async quote(userId: string, currency: string, credit: number): Promise<{ credit: number; fee: number; amount: number }> {
    const { gross, fee } = await this.fees?.depositQuote(userId, currency.toUpperCase(), credit) ?? { gross: credit, fee: 0 };
    return { credit, fee, amount: gross };
  }

  /**
   * `credit` is the amount to land in the wallet; the order is for credit + deposit fee.
   * `methodId` picks one of methods(); omitted = the first one that takes the currency.
   */
  async create(userId: string, currency: string, credit: number, methodId?: string, payer: { ip?: string; device?: 'pc' | 'mobile' } = {}): Promise<DepositOrder> {
    const methods = this.methods();
    if (!methods.length) throw new AppError(503, 'deposit_unavailable', '充值暂未开放');
    const cur = currency.toUpperCase();
    const lim = methodId ? methods.find((m) => m.id === methodId) : methods.find((m) => m.currencies.includes(cur));
    if (methodId && !lim) throw new AppError(400, 'method_unavailable', '该支付方式暂不可用');
    if (!lim || !lim.currencies.includes(cur)) throw new AppError(400, 'currency_unsupported', `暂不支持 ${cur} 充值`);
    const g = this.gateway(lim.gateway);
    if (!Number.isSafeInteger(credit) || credit < lim.minAmount || credit > lim.maxAmount) {
      throw new AppError(400, 'amount_out_of_range', '到账金额超出允许范围');
    }
    const { amount, fee } = await this.quote(userId, cur, credit);

    const id = randomUUID();
    const now = nowIso();
    await transaction(this.db, async () => {
      await this.expireStale(userId);
      const open = Number(
        (await this.db.prepare(`SELECT COUNT(*) AS n FROM deposit_orders WHERE user_id = ? AND status IN ('CREATING', 'PENDING')`).get(userId) as { n: number }).n,
      );
      if (open >= MAX_OPEN_ORDERS) throw new AppError(429, 'too_many_open_orders', '未完成的充值订单太多，请先完成或等待过期');
      await this.db
        .prepare(`INSERT INTO deposit_orders (id, user_id, gateway, currency, amount, fee, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'CREATING', ?, ?)`)
        .run(id, userId, g.name, cur, amount, fee, now, now);
    });

    try {
      const p = await g.createPayment({
        orderId: id,
        currency: cur,
        amount,
        notifyUrl: this.notifyUrl(g.name),
        redirectUrl: this.returnUrl(g.name, id),
        description: `${this.appName()} 钱包充值`,
        ...(lim.method ? { method: lim.method } : {}),
        ...(payer.ip ? { clientIp: payer.ip } : {}),
        ...(payer.device ? { device: payer.device } : {}),
      });
      await this.db
        .prepare(
          `UPDATE deposit_orders SET status = 'PENDING', provider_trade_id = ?, pay_url = ?, pay_address = ?, pay_amount = ?, pay_method = ?,
                  expires_at = ?, updated_at = ? WHERE id = ? AND status = 'CREATING'`,
        )
        .run(p.providerTradeId, p.payUrl, p.payAddress, p.payAmount, p.payMethod, p.expiresAt, nowIso(), id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await this.db.prepare(`UPDATE deposit_orders SET status = 'FAILED', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'CREATING'`).run(reason.slice(0, 500), nowIso(), id);
      if (err instanceof PaymentGatewayError) throw new AppError(err.retryable ? 503 : 424, 'gateway_error', err.message);
      throw err;
    }
    return this.get(id);
  }

  async get(id: string): Promise<DepositOrder> {
    const row = await this.db.prepare('SELECT * FROM deposit_orders WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('Deposit order');
    if (isStale(row)) {
      await this.expireOne(row.id);
      return this.get(id);
    }
    return toOrder(row);
  }

  async listByUser(userId: string, limit = 50): Promise<DepositOrder[]> {
    await this.expireStale(userId);
    return (await this.db.prepare('SELECT * FROM deposit_orders WHERE user_id = ? ORDER BY created_at DESC, seq DESC LIMIT ?').all(userId, limit) as unknown as Row[]).map(toOrder);
  }

  async list(filter: { status?: string; q?: string; limit?: number; offset?: number } = {}): Promise<{ items: Array<DepositOrder & { userEmail: string }>; total: number }> {
    await this.expireStale();
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.status) {
      where.push('d.status = ?');
      args.push(filter.status);
    }
    if (filter.q) {
      where.push('(u.email ILIKE ? OR d.id = ? OR d.provider_trade_id = ? OR d.tx_id = ?)');
      args.push(`%${filter.q.toLowerCase()}%`, filter.q, filter.q, filter.q);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((await this.db.prepare(`SELECT COUNT(*) AS n FROM deposit_orders d JOIN users u ON u.id = d.user_id ${w}`).get(...args) as { n: number }).n);
    const rows = await this.db
      .prepare(`SELECT d.*, u.email AS user_email FROM deposit_orders d JOIN users u ON u.id = d.user_id ${w} ORDER BY d.created_at DESC, d.seq DESC LIMIT ? OFFSET ?`)
      .all(...args, filter.limit ?? 50, filter.offset ?? 0) as unknown as Array<Row & { user_email: string }>;
    return { items: rows.map((r) => ({ ...toOrder(r), userEmail: r.user_email })), total };
  }

  /** Gateway callback. Returns the body to acknowledge with. Throws on bad signature / mismatching data. */
  async handleNotification(gatewayName: string, rawBody: string): Promise<string> {
    const g = this.gateway(gatewayName);
    const n = await g.parseNotification(rawBody, async (orderId) => {
      const row = await this.db.prepare('SELECT currency, amount, pay_amount FROM deposit_orders WHERE id = ?').get(orderId) as
        | { currency: string; amount: number; pay_amount: string | null }
        | undefined;
      return row ? { currency: row.currency, amount: Number(row.amount), payAmount: row.pay_amount } : undefined;
    });
    const row = await this.db.prepare('SELECT * FROM deposit_orders WHERE id = ?').get(n.orderId) as Row | undefined;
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
      await this.markPaid(row.id, { txId: n.txId, payAmount: n.payAmount, paidBy: 'gateway', providerTradeId: n.providerTradeId || null });
      this.log.info({ orderId: row.id, txId: n.txId }, 'deposit paid');
    } else if (n.status === 'EXPIRED') {
      await this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status IN ('CREATING', 'PENDING')`).run(nowIso(), row.id);
    }
    return g.ackBody;
  }

  /**
   * Credit the order (idempotent). Used by the verified gateway callback, the dev simulator, and
   * admins confirming a payment manually (paidBy = admin id).
   */
  async markPaid(id: string, info: { txId?: string | null; payAmount?: string | null; paidBy: string; providerTradeId?: string | null }): Promise<{ order: DepositOrder; deposit: DepositResult }> {
    const deposit = await transaction(this.db, async () => {
      const row = await this.db.prepare('SELECT * FROM deposit_orders WHERE id = ?').get(id) as Row | undefined;
      if (!row) throw notFound('Deposit order');
      // Any non-PAID state (even FAILED: e.g. our create call timed out after the gateway accepted it)
      // is credited — a verified callback means the money arrived.
      if (row.status !== 'PAID') {
        await this.db
          .prepare(
            `UPDATE deposit_orders SET status = 'PAID', tx_id = COALESCE(?, tx_id), pay_amount = COALESCE(?, pay_amount),
                    provider_trade_id = COALESCE(NULLIF(provider_trade_id, ''), ?), paid_at = ?, paid_by = ?, updated_at = ? WHERE id = ?`,
          )
          .run(info.txId ?? null, info.payAmount ?? null, info.providerTradeId ?? null, nowIso(), info.paidBy, nowIso(), id);
      }
      return this.wallet.depositInTransaction(row.user_id, row.currency, Number(row.amount), `deposit:${row.id}`, row.fee === null ? undefined : Number(row.fee));
    });
    return { order: await this.get(id), deposit };
  }

  private async expireStale(userId?: string): Promise<void> {
    const now = nowIso();
    if (userId) {
      await this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE user_id = ? AND status = 'PENDING' AND expires_at IS NOT NULL AND expires_at < ?`).run(now, userId, graceCutoff());
    } else {
      await this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE status = 'PENDING' AND expires_at IS NOT NULL AND expires_at < ?`).run(now, graceCutoff());
    }
  }

  private async expireOne(id: string): Promise<void> {
    await this.db.prepare(`UPDATE deposit_orders SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status = 'PENDING'`).run(nowIso(), id);
  }
}

/** A minute of slack so a payment confirmed right at the deadline isn't shown as expired first. */
const graceCutoff = () => new Date(Date.now() - 60_000).toISOString();
const isStale = (r: Row) => r.status === 'PENDING' && r.expires_at !== null && r.expires_at < graceCutoff();
