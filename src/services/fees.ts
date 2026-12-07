// Card products (BINs) and fee rules.
//
// Resolution: the most specific matching rule wins — user-specific beats global, then product-specific,
// then currency-specific. A missing rule means "no fee".
//   ISSUE   fixed_amount in the card currency, per card product          → charged once at issue
//   ISSUE_SINGLE_USE  same, for single-use cards. When no such rule matches, single-use cards pay the
//           ISSUE fee, so it only needs setting where single-use cards should cost something different.
//   DEPOSIT rate_bps of the deposit + fixed_amount (per currency)         → deducted from the deposit
//   FX      rate_bps of the billing amount, keyed by card product and/or merchant currency → charged
//           when merchant currency ≠ card currency (held at authorization for WALLET cards, booked at clearing)

import { randomUUID } from 'node:crypto';
import { nowIso, type Db } from '../db/database.ts';
import { AppError, notFound } from '../errors.ts';

export const FEE_KINDS = ['ISSUE', 'ISSUE_SINGLE_USE', 'DEPOSIT', 'FX'] as const;
export type FeeKind = (typeof FEE_KINDS)[number];
const isIssue = (k: FeeKind) => k === 'ISSUE' || k === 'ISSUE_SINGLE_USE';
type Money = { currency: string; amount: number };

/** Which kinds of card a product issues. */
export const CARD_TYPES = ['ALL', 'REGULAR', 'SINGLE_USE'] as const;
export type ProductCardTypes = (typeof CARD_TYPES)[number];
export type CardKind = 'regular' | 'singleUse';
/** Card amount range in minor units of the card currency; max 0 = no upper bound. */
export interface AmountRange { min: number; max: number }
/** A product's own ranges; a missing kind falls back to the platform default. */
export type ProductLimits = Partial<Record<CardKind, AmountRange>>;

export interface FeeRule {
  id: string;
  kind: FeeKind;
  productId: string | null;
  currency: string | null;
  userId: string | null;
  fixedAmount: number;
  rateBps: number;
  updatedAt: string;
}

export interface CardProduct {
  id: string;
  name: string;
  description: string | null;
  bin: string | null;
  /** Issuing channel; null = the default channel. */
  provider: string | null;
  enabled: boolean;
  sortOrder: number;
  /** Regular cards, single-use cards, or both. */
  cardTypes: ProductCardTypes;
  limits: ProductLimits;
  /** Only users whose real-name verification is approved may open this product. */
  requireKyc: boolean;
  createdAt: string;
}

interface RuleRow {
  id: string;
  kind: FeeKind;
  product_id: string | null;
  currency: string | null;
  user_id: string | null;
  fixed_amount: number;
  rate_bps: number;
  updated_at: string;
}
interface ProductRow {
  id: string;
  name: string;
  description: string | null;
  bin: string | null;
  provider: string | null;
  enabled: number;
  sort_order: number;
  card_types: string | null;
  limits_json: string | null;
  require_kyc: number;
  created_at: string;
}

const toRule = (r: RuleRow): FeeRule => ({
  id: r.id, kind: r.kind, productId: r.product_id, currency: r.currency, userId: r.user_id,
  fixedAmount: Number(r.fixed_amount), rateBps: Number(r.rate_bps), updatedAt: r.updated_at,
});
const toProduct = (r: ProductRow): CardProduct => ({
  id: r.id, name: r.name, description: r.description, bin: r.bin, provider: r.provider ?? null, enabled: Boolean(r.enabled), sortOrder: Number(r.sort_order),
  cardTypes: (CARD_TYPES as readonly string[]).includes(r.card_types ?? '') ? (r.card_types as ProductCardTypes) : 'ALL',
  limits: r.limits_json ? (JSON.parse(r.limits_json) as ProductLimits) : {},
  requireKyc: Boolean(r.require_kyc),
  createdAt: r.created_at,
});

/** Does the product issue this kind of card? (No product = no restriction.) */
export const productAllows = (p: Pick<CardProduct, 'cardTypes'> | null, kind: CardKind) =>
  !p || p.cardTypes === 'ALL' || p.cardTypes === (kind === 'singleUse' ? 'SINGLE_USE' : 'REGULAR');

function checkRange(r: AmountRange | undefined, label: string): void {
  if (!r) return;
  for (const v of [r.min, r.max]) if (!Number.isSafeInteger(v) || v < 0) throw new AppError(400, 'invalid_limits', `${label}额度必须是非负整数`);
  if (r.max > 0 && r.min > r.max) throw new AppError(400, 'invalid_limits', `${label}最小额度不能大于最大额度`);
}

/** fee = fixed + ceil(amount × bps / 10 000). Rounds up so the platform never under-collects. */
export function computeFee(amount: number, rule: { fixedAmount: number; rateBps: number } | undefined): number {
  if (!rule || amount <= 0) return rule?.fixedAmount ?? 0;
  return rule.fixedAmount + Math.ceil((amount * rule.rateBps) / 10_000);
}

export const bpsFee = (amount: number, bps: number | null | undefined) => (bps && amount > 0 ? Math.ceil((amount * bps) / 10_000) : 0);

export interface UpsertRuleInput {
  kind: FeeKind;
  productId?: string | null;
  currency?: string | null;
  userId?: string | null;
  fixedAmount?: number;
  rateBps?: number;
}

export class FeeService {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  // ---------------- products ----------------

  listProducts(opts: { enabledOnly?: boolean } = {}): CardProduct[] {
    const rows = this.db
      .prepare(`SELECT * FROM card_products ${opts.enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY sort_order, created_at`)
      .all() as unknown as ProductRow[];
    return rows.map(toProduct);
  }

  getProduct(id: string): CardProduct {
    const row = this.db.prepare('SELECT * FROM card_products WHERE id = ?').get(id) as ProductRow | undefined;
    if (!row) throw notFound('Card product');
    return toProduct(row);
  }

  /** cardTypes / limits / requireKyc left undefined keep the current value on update (ALL / none / false on create). */
  saveProduct(input: {
    id?: string; name: string; description?: string | null; bin?: string | null; provider?: string | null; enabled?: boolean; sortOrder?: number;
    cardTypes?: ProductCardTypes; limits?: ProductLimits; requireKyc?: boolean;
  }): CardProduct {
    if (input.bin && !/^\d{6}(\d{2})?$/.test(input.bin)) throw new AppError(400, 'invalid_bin', 'BIN 必须是 6 位或 8 位数字');
    if (input.cardTypes && !CARD_TYPES.includes(input.cardTypes)) throw new AppError(400, 'invalid_card_types', '卡类型无效');
    checkRange(input.limits?.regular, '普通卡');
    checkRange(input.limits?.singleUse, '一次性卡');
    const now = nowIso();
    const cur = input.id ? this.getProduct(input.id) : null;
    const cardTypes = input.cardTypes ?? cur?.cardTypes ?? 'ALL';
    const limits = input.limits ?? cur?.limits ?? {};
    const limitsJson = Object.keys(limits).length ? JSON.stringify(limits) : null;
    const requireKyc = (input.requireKyc ?? cur?.requireKyc ?? false) ? 1 : 0;
    if (cur) {
      this.db
        .prepare('UPDATE card_products SET name = ?, description = ?, bin = ?, provider = ?, enabled = ?, sort_order = ?, card_types = ?, limits_json = ?, require_kyc = ?, updated_at = ? WHERE id = ?')
        .run(input.name, input.description ?? null, input.bin || null, input.provider ?? null, input.enabled === false ? 0 : 1, input.sortOrder ?? 0, cardTypes, limitsJson, requireKyc, now, cur.id);
      return this.getProduct(cur.id);
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO card_products (id, name, description, bin, provider, enabled, sort_order, card_types, limits_json, require_kyc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.name, input.description ?? null, input.bin || null, input.provider ?? null, input.enabled === false ? 0 : 1, input.sortOrder ?? 0, cardTypes, limitsJson, requireKyc, now, now);
    return this.getProduct(id);
  }

  // ---------------- rules ----------------

  listRules(filter: { kind?: FeeKind; userId?: string | null } = {}): FeeRule[] {
    const where: string[] = [];
    const args: (string | null)[] = [];
    if (filter.kind) { where.push('kind = ?'); args.push(filter.kind); }
    if (filter.userId === null) where.push('user_id IS NULL');
    else if (filter.userId) { where.push('user_id = ?'); args.push(filter.userId); }
    const rows = this.db
      .prepare(`SELECT * FROM fee_rules ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY kind, user_id, product_id, currency`)
      .all(...args) as unknown as RuleRow[];
    return rows.map(toRule);
  }

  upsertRule(input: UpsertRuleInput): FeeRule {
    const productId = input.productId || null;
    const currency = input.currency ? input.currency.toUpperCase() : null;
    const userId = input.userId || null;
    const fixed = input.fixedAmount ?? 0;
    const bps = input.rateBps ?? 0;
    if (!Number.isSafeInteger(fixed) || fixed < 0) throw new AppError(400, 'invalid_fee', '固定费用必须为非负整数（最小货币单位）');
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new AppError(400, 'invalid_fee', '费率必须在 0–10000 bps 之间');
    if (isIssue(input.kind) && fixed > 0 && !currency) throw new AppError(400, 'invalid_fee', '开卡费需指定币种');
    if (input.kind === 'FX' && fixed > 0) throw new AppError(400, 'invalid_fee', '换汇费只支持按比例收取');
    if (productId) this.getProduct(productId);
    if (input.kind === 'DEPOSIT' && productId) throw new AppError(400, 'invalid_fee', '充值进入钱包，不区分卡产品，充值手续费不能按卡产品设置');

    const existing = this.db
      .prepare(
        `SELECT id FROM fee_rules WHERE kind = ? AND IFNULL(product_id, '') = ? AND IFNULL(currency, '') = ? AND IFNULL(user_id, '') = ?`,
      )
      .get(input.kind, productId ?? '', currency ?? '', userId ?? '') as { id: string } | undefined;
    const now = nowIso();
    if (existing) {
      this.db.prepare('UPDATE fee_rules SET fixed_amount = ?, rate_bps = ?, updated_at = ? WHERE id = ?').run(fixed, bps, now, existing.id);
      return this.getRule(existing.id);
    }
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO fee_rules (id, kind, product_id, currency, user_id, fixed_amount, rate_bps, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.kind, productId, currency, userId, fixed, bps, now, now);
    return this.getRule(id);
  }

  deleteRule(id: string): FeeRule {
    const rule = this.getRule(id);
    this.db.prepare('DELETE FROM fee_rules WHERE id = ?').run(id);
    return rule;
  }

  getRule(id: string): FeeRule {
    const row = this.db.prepare('SELECT * FROM fee_rules WHERE id = ?').get(id) as RuleRow | undefined;
    if (!row) throw notFound('Fee rule');
    return toRule(row);
  }

  /** Most specific rule for the context, or undefined. */
  resolve(kind: FeeKind, ctx: { userId?: string; productId?: string | null; currency?: string }): FeeRule | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM fee_rules
         WHERE kind = ?
           AND (user_id IS NULL OR user_id = ?)
           AND (product_id IS NULL OR product_id = ?)
           AND (currency IS NULL OR currency = ?)
         ORDER BY (user_id IS NOT NULL) DESC, (product_id IS NOT NULL) DESC, (currency IS NOT NULL) DESC
         LIMIT 1`,
      )
      .get(kind, ctx.userId ?? '', ctx.productId ?? '', ctx.currency?.toUpperCase() ?? '') as RuleRow | undefined;
    if (!row) return undefined;
    const rule = toRule(row);
    // A currency-less ISSUE/DEPOSIT rule's fixed amount has no currency, so only its rate applies.
    if (rule.currency === null && kind !== 'FX') return { ...rule, fixedAmount: 0 };
    return rule;
  }

  issueFee(userId: string, productId: string | null, currency: string, singleUse = false): number {
    const ctx = { userId, productId, currency };
    const rule = (singleUse ? this.resolve('ISSUE_SINGLE_USE', ctx) : undefined) ?? this.resolve('ISSUE', ctx);
    return computeFee(0, rule);
  }

  depositFee(userId: string, currency: string, amount: number): { fee: number; rule?: FeeRule } {
    const rule = this.resolve('DEPOSIT', { userId, currency });
    return { fee: Math.min(computeFee(amount, rule), amount), rule };
  }

  /**
   * What the user must pay so that `credit` lands in the wallet after the deposit fee: the smallest
   * gross with gross - fee(gross) >= credit.
   */
  depositQuote(userId: string, currency: string, credit: number): { gross: number; fee: number } {
    const rule = this.resolve('DEPOSIT', { userId, currency });
    if (!rule || (!rule.fixedAmount && !rule.rateBps)) return { gross: credit, fee: 0 };
    if (rule.rateBps >= 10_000) throw new AppError(400, 'invalid_fee', '充值手续费率配置异常，请联系客服');
    const net = (g: number) => g - Math.min(computeFee(g, rule), g);
    let gross = Math.ceil(((credit + rule.fixedAmount) * 10_000) / (10_000 - rule.rateBps));
    while (net(gross) < credit) gross++;
    while (gross > credit && net(gross - 1) >= credit) gross--;
    return { gross, fee: gross - credit };
  }

  /** FX fee rate in bps for paying a merchant in `merchantCurrency` with a `cardCurrency` card of `productId`. */
  fxRateBps(userId: string, productId: string | null, cardCurrency: string, merchantCurrency: string | undefined): number | null {
    if (!merchantCurrency || merchantCurrency.toUpperCase() === cardCurrency.toUpperCase()) return null;
    return this.resolve('FX', { userId, productId, currency: merchantCurrency })?.rateBps ?? 0;
  }

  /** A product's own (platform-wide, not per-user) fee overrides; null = falls back to the defaults. */
  productFees(productId: string): { issueFee: Money | null; singleUseIssueFee: Money | null; fxRateBps: number | null } {
    const own = this.listRules({ userId: null }).filter((r) => r.productId === productId);
    const money = (kind: FeeKind) => {
      const r = own.find((r) => r.kind === kind && r.currency);
      return r ? { currency: r.currency!, amount: r.fixedAmount } : null;
    };
    const fx = own.find((r) => r.kind === 'FX' && !r.currency);
    return { issueFee: money('ISSUE'), singleUseIssueFee: money('ISSUE_SINGLE_USE'), fxRateBps: fx ? fx.rateBps : null };
  }

  /**
   * Set or clear a product's overrides in one go. `undefined` leaves a fee as is; `null` removes the
   * override so the product falls back to the platform default.
   */
  setProductFees(productId: string, fees: { issueFee?: Money | null; singleUseIssueFee?: Money | null; fxRateBps?: number | null }): void {
    this.getProduct(productId);
    const own = () => this.listRules({ userId: null }).filter((r) => r.productId === productId);
    const setIssue = (kind: FeeKind, fee: Money | null | undefined) => {
      if (fee === undefined) return;
      for (const r of own().filter((r) => r.kind === kind)) this.deleteRule(r.id);
      if (fee) this.upsertRule({ kind, productId, currency: fee.currency, fixedAmount: fee.amount });
    };
    setIssue('ISSUE', fees.issueFee);
    setIssue('ISSUE_SINGLE_USE', fees.singleUseIssueFee);
    if (fees.fxRateBps !== undefined) {
      const generic = own().find((r) => r.kind === 'FX' && !r.currency);
      if (fees.fxRateBps === null) { if (generic) this.deleteRule(generic.id); }
      else this.upsertRule({ kind: 'FX', productId, rateBps: fees.fxRateBps });
    }
  }

  /** User-facing price list. `available` hides products whose channel cannot issue right now. */
  pricing(userId: string, currency: string, available: (p: CardProduct) => boolean = () => true) {
    const products = this.listProducts({ enabledOnly: true })
      .filter(available)
      .map((p) => ({
        id: p.id, name: p.name, description: p.description, bin: p.bin, provider: p.provider, sortOrder: p.sortOrder, cardTypes: p.cardTypes, requireKyc: p.requireKyc,
        issueFee: this.issueFee(userId, p.id, currency),
        singleUseIssueFee: this.issueFee(userId, p.id, currency, true),
        fxBps: this.resolve('FX', { userId, productId: p.id, currency: '___' })?.rateBps ?? 0,
        /** The product has its own FX rule, so the per-currency defaults do not apply to it. */
        fxOwn: this.resolve('FX', { userId, productId: p.id, currency: '___' })?.productId === p.id,
      }));
    const dep = this.resolve('DEPOSIT', { userId, currency });
    const fxRules = this.db
      .prepare(`SELECT DISTINCT currency FROM fee_rules WHERE kind = 'FX' AND currency IS NOT NULL AND (user_id IS NULL OR user_id = ?)`)
      .all(userId) as Array<{ currency: string }>;
    return {
      currency,
      products,
      defaultIssueFee: this.issueFee(userId, null, currency),
      defaultSingleUseIssueFee: this.issueFee(userId, null, currency, true),
      deposit: { rateBps: dep?.rateBps ?? 0, fixedAmount: dep?.fixedAmount ?? 0 },
      fx: {
        defaultBps: this.resolve('FX', { userId, currency: '___' })?.rateBps ?? 0,
        byCurrency: Object.fromEntries(fxRules.map((r) => [r.currency, this.resolve('FX', { userId, currency: r.currency })?.rateBps ?? 0])),
      },
    };
  }
}
