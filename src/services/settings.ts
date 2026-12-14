// Runtime settings editable from the admin console. Stored as JSON per key; secret fields are
// sealed with SecretBox and never returned by `view()` (only whether one is set).

import { z } from 'zod';
import { nowIso, type Db } from '../db/database.ts';
import type { SecretBox } from '../security/secretBox.ts';

export const smtpSchema = z.object({
  enabled: z.boolean().default(false),
  host: z.string().trim().max(200).default(''),
  port: z.number().int().min(1).max(65535).default(465),
  /** true = implicit TLS (465); false = STARTTLS when the server offers it (587/25). */
  secure: z.boolean().default(true),
  user: z.string().trim().max(200).default(''),
  /** Sealed. */
  password: z.string().max(2000).optional(),
  from: z.string().trim().max(200).default(''),
});
export type SmtpSettings = z.output<typeof smtpSchema>;

/**
 * Card amount range in minor units of the card's currency (all card currencies have 2 decimals).
 * PREFUNDED: the amount loaded at issue, and the card's total after a top-up.
 * WALLET: the lifetime cap if one is set, else the per-transaction limit.
 * max 0 = no upper bound.
 */
export const amountRangeSchema = z
  .object({
    min: z.number().int().min(0).max(1_000_000_000).default(0),
    max: z.number().int().min(0).max(1_000_000_000).default(0),
  })
  .refine((r) => r.max === 0 || r.min <= r.max, { message: '最小额度不能大于最大额度' });
export type AmountRange = z.output<typeof amountRangeSchema>;

export const cardLimitSchema = z.object({
  /** Max live (non-closed) regular cards per user. 0 = unlimited. */
  defaultMaxCards: z.number().int().min(0).max(1000).default(5),
  /** Max live (non-closed) single-use cards per user, counted apart from regular cards. 0 = unlimited. */
  defaultMaxSingleUseCards: z.number().int().min(0).max(1000).default(5),
  /** Default amount range for regular (multi-use) cards; products may override. */
  regular: amountRangeSchema.default({ min: 0, max: 0 }),
  /** Default amount range for single-use cards; products may override. */
  singleUse: amountRangeSchema.default({ min: 0, max: 0 }),
});
export type CardLimitSettings = z.output<typeof cardLimitSchema>;

export const BEPUSDT_TRADE_TYPES = [
  'usdt.trc20', 'usdc.trc20', 'tron.trx', 'usdt.erc20', 'usdc.erc20', 'ethereum.eth', 'usdt.polygon', 'usdc.polygon',
  'usdt.bep20', 'usdc.bep20', 'bsc.bnb', 'usdt.aptos', 'usdc.aptos', 'usdt.solana', 'usdc.solana', 'usdt.xlayer',
  'usdc.xlayer', 'usdt.arbitrum', 'usdc.arbitrum', 'usdc.base', 'usdt.plasma', 'usdt.ton', 'ton.gram',
] as const;
/** Fiat currencies BEpusdt can price an order in. */
export const BEPUSDT_FIATS = ['USD', 'CNY', 'EUR', 'GBP', 'JPY'] as const;

export const bepusdtSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().trim().max(300).default(''),
  /** API token (对接令牌). Sealed. */
  token: z.string().max(2000).optional(),
  tradeType: z.enum(BEPUSDT_TRADE_TYPES).default('usdt.trc20'),
  /** Wallet currencies users may top up (each must be a BEpusdt fiat). */
  currencies: z.array(z.enum(BEPUSDT_FIATS)).min(1).default(['USD']),
  /** Order lifetime in seconds (BEpusdt minimum 120). */
  timeout: z.number().int().min(120).max(86_400).default(1200),
  /** Optional forced rate, BEpusdt syntax: "7.4", "~1.02", "+0.3". Empty = gateway rate. */
  rate: z.string().trim().max(20).regex(/^([~+-]?[0-9]+(\.[0-9]+)?)?$/, '汇率格式不正确').default(''),
  /** Per-order limits, minor units. */
  minAmount: z.number().int().min(1).default(1_000),
  maxAmount: z.number().int().min(1).default(1_000_000),
});
export type BepusdtSettings = z.output<typeof bepusdtSchema>;

/** Currencies the platform can offer for cards and wallets (all have 2 decimals). */
export const PLATFORM_CURRENCIES = ['USD', 'EUR', 'GBP', 'HKD', 'SGD', 'AUD'] as const;

/** Payment types an EPay (易支付) site may offer; which ones work depends on the site. */
export const EPAY_TYPES = ['alipay', 'wxpay', 'qqpay', 'bank', 'jdpay', 'paypal'] as const;
export type EpayType = (typeof EPAY_TYPES)[number];

/** CNY per 1 unit of a wallet currency, e.g. "7.25"; "" = that currency cannot be topped up via EPay. */
const epayRate = z.string().trim().max(20).regex(/^([0-9]+(\.[0-9]{1,6})?)?$/, '汇率格式不正确').default('');

export const epaySchema = z.object({
  enabled: z.boolean().default(false),
  /** Site root, e.g. https://pay.example.com (submit.php / mapi.php live under it). */
  baseUrl: z.string().trim().max(300).default(''),
  /** 商户 ID. */
  pid: z.string().trim().max(40).default(''),
  /** 商户密钥 (MD5). Sealed. */
  key: z.string().max(2000).optional(),
  /** submit: redirect to the site's cashier (works everywhere); mapi: API order, returns pay link / QR. */
  mode: z.enum(['submit', 'mapi']).default('submit'),
  /** Offered to users, in this order. */
  types: z.array(z.enum(EPAY_TYPES)).min(1, '至少开放一种支付方式').default(['alipay', 'wxpay']),
  /** EPay charges in CNY: the wallet currencies it can take, each with its rate. */
  rates: z.object(Object.fromEntries(PLATFORM_CURRENCIES.map((c) => [c, epayRate])) as Record<(typeof PLATFORM_CURRENCIES)[number], typeof epayRate>).prefault({}),
  /** Minutes before an unpaid order is shown as expired (a late verified payment is still credited). */
  timeoutMinutes: z.number().int().min(5).max(1440).default(30),
  /** Per-order limits, minor units of the wallet currency. */
  minAmount: z.number().int().min(1).default(1_000),
  maxAmount: z.number().int().min(1).default(1_000_000),
});
export type EpaySettings = z.output<typeof epaySchema>;

export const channelSettingsSchema = z.object({
  /** Default issuing channel chosen in the admin console; '' = DEFAULT_PROVIDER from the environment. */
  defaultChannel: z.string().max(40).default(''),
});


export const currencySettingsSchema = z.object({
  /** Currencies users may open cards in. */
  card: z.array(z.enum(PLATFORM_CURRENCIES)).min(1, '至少开放一个开卡币种').default([...PLATFORM_CURRENCIES]),
  /** Wallet currencies users may top up (further limited to what the active gateway supports). */
  deposit: z.array(z.enum(PLATFORM_CURRENCIES)).min(1, '至少开放一个充值币种').default(['USD']),
});
export type CurrencySettings = z.output<typeof currencySettingsSchema>;

export const brandingSchema = z.object({
  /** Shown as the site's name; '' = APP_NAME from the environment. */
  siteName: z.string().trim().max(40).default(''),
  /** Uploaded favicon / logo (base64, checked by BrandingService); '' = the built-in icon. */
  iconMime: z.string().max(40).default(''),
  iconData: z.string().max(400_000).default(''),
  iconUpdatedAt: z.string().max(40).default(''),
});

const SCHEMAS = { branding: brandingSchema, smtp: smtpSchema, cards: cardLimitSchema, bepusdt: bepusdtSchema, epay: epaySchema, channels: channelSettingsSchema, currencies: currencySettingsSchema } as const;
type Key = keyof typeof SCHEMAS;
type ValueOf<K extends Key> = z.output<(typeof SCHEMAS)[K]>;
const SECRET_FIELDS: Record<Key, string[]> = { branding: [], smtp: ['password'], cards: [], bepusdt: ['token'], epay: ['key'], channels: [], currencies: [] };

export class SettingsService {
  private readonly db: Db;
  private readonly box: SecretBox;
  private readonly cache = new Map<Key, { value: unknown; updatedAt: string | null }>();

  constructor(db: Db, box: SecretBox) {
    this.db = db;
    this.box = box;
  }

  /** Loads every settings row into memory; reads after this are synchronous. Call once at startup. */
  async init(): Promise<void> {
    const rows = await this.db.prepare('SELECT key, value_json, updated_at FROM settings').all<{ key: string; value_json: string; updated_at: string }>();
    this.cache.clear();
    for (const r of rows) if (r.key in SCHEMAS) this.cache.set(r.key as Key, this.parse(r.key as Key, r));
  }

  /** Stored value (secrets still sealed), defaults applied. */
  get<K extends Key>(key: K): ValueOf<K> {
    return this.load(key).value as ValueOf<K>;
  }

  updatedAt(key: Key): string | null {
    return this.load(key).updatedAt;
  }

  /** Decrypts a sealed secret field. */
  secret(key: Key, field: string): string | undefined {
    const sealed = (this.get(key) as Record<string, unknown>)[field];
    return typeof sealed === 'string' && sealed ? this.box.open(sealed) : undefined;
  }

  /**
   * Replace a settings object. Secret fields: `undefined` keeps the stored value, '' clears it,
   * anything else is sealed and stored.
   */
  async set<K extends Key>(key: K, input: Record<string, unknown>, updatedBy: string | null): Promise<ValueOf<K>> {
    const current = this.get(key) as Record<string, unknown>;
    const next: Record<string, unknown> = { ...input };
    for (const f of SECRET_FIELDS[key]) {
      const v = input[f];
      if (v === undefined) next[f] = current[f];
      else if (v === '') delete next[f];
      else next[f] = this.box.seal(String(v));
    }
    const value = SCHEMAS[key].parse(next);
    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(key, JSON.stringify(value), now, updatedBy);
    this.cache.set(key, { value, updatedAt: now });
    return value as ValueOf<K>;
  }

  /** Safe for the admin UI: secret fields replaced by `has<Field>` booleans. */
  view<K extends Key>(key: K): Record<string, unknown> {
    const v = { ...(this.get(key) as Record<string, unknown>) };
    for (const f of SECRET_FIELDS[key]) {
      v[`has${f[0]!.toUpperCase()}${f.slice(1)}`] = typeof v[f] === 'string' && v[f] !== '';
      delete v[f];
    }
    return { ...v, updatedAt: this.updatedAt(key) };
  }

  private load(key: Key): { value: unknown; updatedAt: string | null } {
    const hit = this.cache.get(key);
    if (hit) return hit;
    const entry = this.parse(key, undefined);
    this.cache.set(key, entry);
    return entry;
  }

  private parse(key: Key, row: { value_json: string; updated_at: string } | undefined): { value: unknown; updatedAt: string | null } {
    let value: unknown;
    try {
      value = SCHEMAS[key].parse(row ? JSON.parse(row.value_json) : {});
    } catch {
      value = SCHEMAS[key].parse({});
    }
    return { value, updatedAt: row?.updated_at ?? null };
  }
}
