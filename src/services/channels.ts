// Issuing channels (上游渠道). Two sources:
//   env:   built at startup from environment variables (read-only here, can be enabled/disabled)
//   admin: created in the admin console; adapter options stored sealed in `channels`
// Every change is applied to the live ProviderRegistry, so no restart is needed. A disabled channel
// still serves what already exists on it (webhooks, card actions, authorizations) but issues nothing new.

import { join } from 'node:path';
import { z } from 'zod';
import { nowIso, type Db } from '../db/database.ts';
import { AppError, conflict, notFound } from '../errors.ts';
import { AirwallexAdapter } from '../providers/airwallex/adapter.ts';
import { MockAdapter } from '../providers/mock/adapter.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { CARDHOLDER_POLICIES, type CardholderPolicy, type CardIssuingProvider } from '../providers/types.ts';
import type { SecretBox } from '../security/secretBox.ts';
import type { SettingsService } from './settings.ts';

export const CHANNEL_TYPES = ['airwallex', 'mock'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

export const AIRWALLEX_BASE_URLS = {
  sandbox: 'https://api.sandbox.airwallex.com',
  production: 'https://api.airwallex.com',
} as const;

const secret = z.string().trim().max(2000);
export const airwallexChannelSchema = z.object({
  environment: z.enum(['sandbox', 'production']).default('sandbox'),
  clientId: z.string().trim().min(1, '请填写 Client ID').max(200),
  apiKey: secret.optional(),
  apiVersion: z.string().trim().max(20).regex(/^(\d{4}-\d{2}-\d{2})?$/, 'API 版本格式为 YYYY-MM-DD').optional(),
  onBehalfOf: z.string().trim().max(100).optional(),
  webhookSecret: secret.optional(),
  remoteAuthSecret: secret.optional(),
  cardDetails: z.enum(['iframe', 'api']).default('iframe'),
  programPurpose: z.enum(['COMMERCIAL', 'CONSUMER']).default('COMMERCIAL'),
  cardholderPolicy: z.enum(CARDHOLDER_POLICIES).default('AUTO'),
}).refine((c) => !(c.programPurpose === 'CONSUMER' && c.cardholderPolicy === 'DELEGATE'), {
  message: 'CONSUMER 卡只能开实名卡（is_personalized 必须为 true），不能选"只开 DELEGATE 不记名卡"',
  path: ['cardholderPolicy'],
});
type AirwallexChannelConfig = z.output<typeof airwallexChannelSchema>;
const AIRWALLEX_SECRETS = ['apiKey', 'webhookSecret', 'remoteAuthSecret'] as const;
const AIRWALLEX_REQUIRED_SECRETS = { apiKey: 'API Key', webhookSecret: 'Webhook 密钥' } as const;

export const channelName = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{1,31}$/, '渠道标识只能用小写字母、数字和 -，以字母开头，2–32 位');

export interface ChannelView {
  name: string;
  type: ChannelType | 'unknown';
  displayName: string;
  source: 'env' | 'admin';
  enabled: boolean;
  isDefault: boolean;
  sortOrder: number;
  /** Adapter could not be built from the stored config (shown so the admin can fix it). */
  error: string | null;
  /** singleUse: the channel issues single-use cards now (adapter supports it and the admin allows it). */
  capabilities: { walletCards: boolean; secureIframe: boolean; singleUse: boolean };
  /** The adapter can issue single-use cards at all (the admin switch is only offered then). */
  singleUseSupported: boolean;
  /** Cardholder type the channel creates (env channels included). */
  cardholderPolicy: CardholderPolicy;
  webhookUrl: string;
  remoteAuthUrl: string;
  /** Non-secret config + has<Secret> flags (admin channels only). */
  config: Record<string, unknown> | null;
  usage: { cardholders: number; cards: number; products: number };
  updatedAt: string | null;
}

interface ChannelRow {
  name: string;
  type: ChannelType;
  display_name: string;
  config_sealed: string;
  created_at: string;
  updated_at: string;
}
interface StateRow {
  name: string;
  enabled: number;
  display_name: string | null;
  sort_order: number;
  single_use: number | null;
  updated_at: string;
}

export interface ChannelServiceOptions {
  /** Allow mock channels (local development only). */
  devTools?: boolean;
  /** Directory for mock channels' state files; undefined = in memory. */
  dataDir?: string;
  /** Public origin, to show full webhook / remote-auth URLs to the admin. */
  publicBaseUrl?: string;
}

export class ChannelService {
  private readonly db: Db;
  private readonly box: SecretBox;
  private readonly registry: ProviderRegistry;
  private readonly settings: SettingsService;
  private readonly opts: ChannelServiceOptions;
  /** Channels that were registered before admin channels were loaded (environment variables). */
  private readonly envNames: Set<string>;
  private readonly envDefault: string;
  private readonly buildErrors = new Map<string, string>();

  constructor(db: Db, box: SecretBox, registry: ProviderRegistry, settings: SettingsService, opts: ChannelServiceOptions = {}) {
    this.db = db;
    this.box = box;
    this.registry = registry;
    this.settings = settings;
    this.opts = opts;
    this.envNames = new Set(registry.names());
    this.envDefault = registry.defaultNameOf();
  }

  /** Registers the channels saved in the database. Call once at startup. */
  init(): Promise<void> {
    return this.load();
  }

  /** Register admin channels and apply enabled flags + the default chosen in the admin console. */
  private async load(): Promise<void> {
    for (const row of await this.rows()) {
      if (this.envNames.has(row.name)) continue; // env wins on a name clash
      try {
        this.registry.set(this.build(row.type, row.name, this.openConfig(row)));
        this.buildErrors.delete(row.name);
      } catch (err) {
        this.buildErrors.set(row.name, err instanceof Error ? err.message : String(err));
      }
    }
    for (const st of await this.db.prepare('SELECT * FROM channel_state').all() as unknown as StateRow[]) {
      if (!this.registry.has(st.name)) continue;
      this.registry.setEnabled(st.name, Boolean(st.enabled));
      if (st.single_use !== null) this.registry.setSingleUse(st.name, Boolean(st.single_use));
    }
    const chosen = (this.settings.get('channels')).defaultChannel;
    if (chosen && this.registry.issuable(chosen)) this.registry.setDefault(chosen);
    await this.settleDefault();
  }

  /**
   * When the default channel (DEFAULT_PROVIDER, or the one chosen in the admin console) does not exist or is
   * disabled, use the first enabled channel in the admin's order instead of failing every new cardholder and
   * card. Not saved: choosing a default in the admin console still wins.
   */
  private async settleDefault(): Promise<void> {
    if (this.registry.issuable(this.registry.defaultNameOf())) return;
    const order = new Map((await this.db.prepare('SELECT name, sort_order FROM channel_state').all() as unknown as { name: string; sort_order: number }[]).map((r) => [r.name, r.sort_order]));
    const first = this.registry.names().filter((n) => this.registry.issuable(n))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0) || a.localeCompare(b))[0];
    if (first) this.registry.setDefault(first);
  }

  async list(): Promise<ChannelView[]> {
    const rows = new Map((await this.rows()).map((r) => [r.name, r]));
    const names = [...new Set([...this.registry.names(), ...rows.keys()])];
    return (await Promise.all(names.map((n) => this.view(n, rows.get(n))))).sort((a, b) => a.sortOrder - b.sortOrder || Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  }

  async get(name: string): Promise<ChannelView> {
    const row = await this.row(name);
    if (!row && !this.registry.has(name)) throw notFound('Channel');
    return this.view(name, row);
  }

  /** Channels that can take new cards, for product forms and the user-facing price list. */
  issuableNames(): string[] {
    return this.registry.names().filter((n) => this.registry.issuable(n));
  }

  async displayName(name: string): Promise<string> {
    return (await this.state(name))?.display_name || (await this.row(name))?.display_name || name;
  }

  async create(input: { name: string; type: ChannelType; displayName: string; config: Record<string, unknown> }): Promise<ChannelView> {
    const name = channelName.parse(input.name);
    if (this.registry.has(name) || await this.row(name)) throw conflict('channel_exists', `渠道标识 ${name} 已存在`);
    const config = this.prepareConfig(input.type, input.config, undefined);
    const adapter = this.build(input.type, name, config);
    const now = nowIso();
    await this.db
      .prepare('INSERT INTO channels (name, type, display_name, config_sealed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, input.type, input.displayName, this.box.seal(JSON.stringify(config)), now, now);
    await this.saveState(name, { display_name: input.displayName });
    this.registry.set(adapter);
    this.registry.setEnabled(name, true);
    await this.settleDefault();
    return this.get(name);
  }

  /**
   * Change a channel. Secret fields left empty keep their stored value. Env channels accept only
   * displayName, sortOrder and singleUse.
   */
  async update(name: string, input: { displayName?: string; config?: Record<string, unknown>; sortOrder?: number; singleUse?: boolean }): Promise<ChannelView> {
    const row = await this.row(name);
    if (!row) {
      if (!this.registry.has(name)) throw notFound('Channel');
      if (input.config) throw new AppError(400, 'channel_env_readonly', '该渠道由环境变量配置，请修改服务器环境变量');
    }
    if (row && input.config) {
      const config = this.prepareConfig(row.type, input.config, this.openConfig(row));
      const adapter = this.build(row.type, name, config);
      await this.db.prepare('UPDATE channels SET config_sealed = ?, updated_at = ? WHERE name = ?').run(this.box.seal(JSON.stringify(config)), nowIso(), name);
      this.registry.set(adapter);
      this.buildErrors.delete(name);
    }
    if (row && input.displayName) await this.db.prepare('UPDATE channels SET display_name = ?, updated_at = ? WHERE name = ?').run(input.displayName, nowIso(), name);
    if (input.singleUse && this.registry.has(name) && !this.registry.get(name).supportsSingleUse) {
      throw new AppError(400, 'single_use_unsupported', '该渠道不支持一次性卡');
    }
    await this.saveState(name, {
      ...(input.displayName ? { display_name: input.displayName } : {}),
      ...(input.sortOrder !== undefined ? { sort_order: input.sortOrder } : {}),
      ...(input.singleUse !== undefined ? { single_use: input.singleUse ? 1 : 0 } : {}),
    });
    if (input.singleUse !== undefined && this.registry.has(name)) this.registry.setSingleUse(name, input.singleUse);
    return this.get(name);
  }

  async setEnabled(name: string, enabled: boolean): Promise<ChannelView> {
    if (!this.registry.has(name)) throw notFound('Channel');
    if (!enabled && this.registry.defaultNameOf() === name) throw conflict('channel_is_default', '默认渠道不能停用，请先把其他渠道设为默认');
    await this.saveState(name, { enabled: enabled ? 1 : 0 });
    this.registry.setEnabled(name, enabled);
    await this.settleDefault();
    return this.get(name);
  }

  async setDefault(name: string): Promise<ChannelView> {
    if (!this.registry.issuable(name)) throw conflict('channel_unavailable', '只能把已启用的渠道设为默认');
    this.registry.setDefault(name);
    await this.settings.set('channels', { defaultChannel: name }, null);
    return this.get(name);
  }

  /** Delete an admin channel that was never used. Used channels can only be disabled. */
  async remove(name: string): Promise<void> {
    const row = await this.row(name);
    if (!row) throw this.registry.has(name) ? new AppError(400, 'channel_env_readonly', '环境变量配置的渠道不能在后台删除') : notFound('Channel');
    const u = await this.usage(name);
    if (u.cardholders || u.cards || u.products) throw conflict('channel_in_use', '渠道已有持卡人、卡片或卡产品，只能停用，不能删除');
    if (this.registry.defaultNameOf() === name) throw conflict('channel_is_default', '默认渠道不能删除');
    await this.db.prepare('DELETE FROM channels WHERE name = ?').run(name);
    await this.db.prepare('DELETE FROM channel_state WHERE name = ?').run(name);
    if (this.registry.has(name)) this.registry.remove(name);
    this.buildErrors.delete(name);
  }

  async test(name: string): Promise<{ ok: true; ms: number }> {
    const p = this.registry.get(name);
    const started = performance.now();
    await p.testConnection?.();
    return { ok: true, ms: Math.round(performance.now() - started) };
  }

  // ---------------- internals ----------------

  private build(type: ChannelType, name: string, config: Record<string, unknown>): CardIssuingProvider {
    if (type === 'mock') {
      if (!this.opts.devTools) throw new AppError(400, 'mock_disabled', '模拟渠道只能在开发模式下使用');
      return new MockAdapter({ name, secureFrame: true, persistPath: this.opts.dataDir ? join(this.opts.dataDir, `mock-issuer-${name}.json`) : undefined });
    }
    if (type === 'airwallex') {
      const c = config as AirwallexChannelConfig;
      return new AirwallexAdapter({
        name,
        baseUrl: AIRWALLEX_BASE_URLS[c.environment],
        clientId: c.clientId,
        apiKey: c.apiKey ?? '',
        apiVersion: c.apiVersion || undefined,
        onBehalfOf: c.onBehalfOf || undefined,
        webhookSecret: c.webhookSecret ?? '',
        remoteAuthSecret: c.remoteAuthSecret || undefined,
        cardDetails: c.cardDetails,
        programPurpose: c.programPurpose,
        cardholderPolicy: c.cardholderPolicy,
      });
    }
    throw new AppError(400, 'unknown_channel_type', `不支持的渠道类型：${String(type)}`);
  }

  /** Validate, keep stored secrets that were left empty, and require the mandatory ones. */
  private prepareConfig(type: ChannelType, input: Record<string, unknown>, current: Record<string, unknown> | undefined): Record<string, unknown> {
    if (type === 'mock') return {};
    if (type !== 'airwallex') throw new AppError(400, 'unknown_channel_type', `不支持的渠道类型：${String(type)}`);
    const parsed = airwallexChannelSchema.parse(input) as Record<string, unknown>;
    for (const f of AIRWALLEX_SECRETS) if (!parsed[f] && current?.[f]) parsed[f] = current[f];
    for (const [f, label] of Object.entries(AIRWALLEX_REQUIRED_SECRETS)) {
      if (!parsed[f]) throw new AppError(400, 'channel_config_invalid', `请填写 ${label}`);
    }
    return parsed;
  }

  private publicConfig(type: ChannelType, config: Record<string, unknown>): Record<string, unknown> {
    if (type !== 'airwallex') return {};
    const out: Record<string, unknown> = { ...config };
    for (const f of AIRWALLEX_SECRETS) {
      out[`has${f[0]!.toUpperCase()}${f.slice(1)}`] = Boolean(config[f]);
      delete out[f];
    }
    return out;
  }

  private async view(name: string, row: ChannelRow | undefined): Promise<ChannelView> {
    const st = await this.state(name);
    const p = this.registry.has(name) ? this.registry.get(name) : undefined;
    let config: Record<string, unknown> | null = null;
    if (row) {
      try { config = this.publicConfig(row.type, this.openConfig(row)); } catch { config = null; }
    }
    const type: ChannelView['type'] = row?.type ?? (p instanceof AirwallexAdapter ? 'airwallex' : p instanceof MockAdapter ? 'mock' : 'unknown');
    return {
      name,
      type,
      displayName: st?.display_name || row?.display_name || name,
      source: row && !this.envNames.has(name) ? 'admin' : 'env',
      enabled: p ? this.registry.issuable(name) : false,
      isDefault: this.registry.defaultNameOf() === name,
      sortOrder: st?.sort_order ?? 0,
      error: this.buildErrors.get(name) ?? (p ? null : '渠道未加载'),
      capabilities: { walletCards: Boolean(p?.remoteAuth), secureIframe: Boolean(p?.createCardDetailsFrame), singleUse: this.registry.singleUse(name) },
      singleUseSupported: p?.supportsSingleUse === true,
      cardholderPolicy: p?.cardholderPolicy ?? 'AUTO',
      webhookUrl: `${this.opts.publicBaseUrl ?? ''}/webhooks/${name}`,
      remoteAuthUrl: `${this.opts.publicBaseUrl ?? ''}/remote-auth/${name}`,
      config,
      usage: await this.usage(name),
      updatedAt: row?.updated_at ?? st?.updated_at ?? null,
    };
  }

  async usage(name: string): Promise<{ cardholders: number; cards: number; products: number }> {
    const n = async (sql: string) => Number((await this.db.prepare(sql).get(name) as { n: number }).n);
    return {
      cardholders: await n('SELECT COUNT(*) AS n FROM cardholders WHERE provider = ?'),
      cards: await n('SELECT COUNT(*) AS n FROM cards WHERE provider = ? AND deleted_at IS NULL'),
      // Products without a channel issue on the default one.
      products: Number((await this.db.prepare('SELECT COUNT(*) AS n FROM card_products WHERE provider = ? OR (provider IS NULL AND ? = ?)').get(name, name, this.registry.defaultNameOf()) as { n: number }).n),
    };
  }

  /** Channel types the admin may create here. */
  creatableTypes(): ChannelType[] {
    return this.opts.devTools ? ['airwallex', 'mock'] : ['airwallex'];
  }

  /** Fallback channel when the admin has not chosen one. */
  envDefaultName(): string {
    return this.envDefault;
  }

  private async rows(): Promise<ChannelRow[]> {
    return await this.db.prepare('SELECT * FROM channels ORDER BY created_at').all() as unknown as ChannelRow[];
  }

  private async row(name: string): Promise<ChannelRow | undefined> {
    return await this.db.prepare('SELECT * FROM channels WHERE name = ?').get(name) as ChannelRow | undefined;
  }

  private async state(name: string): Promise<StateRow | undefined> {
    return await this.db.prepare('SELECT * FROM channel_state WHERE name = ?').get(name) as StateRow | undefined;
  }

  private async saveState(name: string, patch: Partial<Pick<StateRow, 'enabled' | 'display_name' | 'sort_order' | 'single_use'>>): Promise<void> {
    const cur = await this.state(name);
    const next = { enabled: cur?.enabled ?? 1, display_name: cur?.display_name ?? null, sort_order: cur?.sort_order ?? 0, single_use: cur?.single_use ?? null, ...patch };
    await this.db
      .prepare(
        `INSERT INTO channel_state (name, enabled, display_name, sort_order, single_use, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, display_name = excluded.display_name, sort_order = excluded.sort_order,
           single_use = excluded.single_use, updated_at = excluded.updated_at`,
      )
      .run(name, next.enabled, next.display_name, next.sort_order, next.single_use, nowIso());
  }

  private openConfig(row: ChannelRow): Record<string, unknown> {
    return JSON.parse(this.box.open(row.config_sealed)) as Record<string, unknown>;
  }
}
