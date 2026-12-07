import { randomUUID } from 'node:crypto';
import type { CardholderStatus, CardholderType } from '../domain/types.ts';
import { nowIso, type Db } from '../db/database.ts';
import { conflict, notFound } from '../errors.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { CardholderIdentity, CreateCardholderInput, ProviderCardholder, UpdateCardholderInput } from '../providers/types.ts';
import type { KycIdentity } from './kyc.ts';
import type { UserService } from './users.ts';

export interface Cardholder {
  id: string;
  userId: string;
  provider: string;
  providerCardholderId: string;
  type: CardholderType;
  email: string;
  status: CardholderStatus;
  /** Set when a DELEGATE asked to become INDIVIDUAL; cleared by the type flipping to INDIVIDUAL. */
  upgradeRequestedAt: string | null;
  /** Last error pushing the platform's approved identity to this channel (admin can retry). */
  syncError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  user_id: string;
  provider: string;
  provider_cardholder_id: string;
  type: CardholderType;
  email: string;
  status: CardholderStatus;
  upgrade_requested_at: string | null;
  sync_error?: string | null;
  created_at: string;
  updated_at: string;
}

const toCardholder = (r: Row): Cardholder => ({
  id: r.id,
  userId: r.user_id,
  provider: r.provider,
  providerCardholderId: r.provider_cardholder_id,
  type: r.type,
  email: r.email,
  status: r.status,
  upgradeRequestedAt: r.type === 'DELEGATE' ? r.upgrade_requested_at : null,
  syncError: r.sync_error ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class CardholderService {
  private readonly db: Db;
  private readonly providers: ProviderRegistry;
  private readonly users: UserService;
  /** Platform KYC: the user's approved identity, or null. */
  private readonly identityOf: (userId: string) => KycIdentity | null;

  constructor(db: Db, providers: ProviderRegistry, users: UserService, identityOf: (userId: string) => KycIdentity | null = () => null) {
    this.db = db;
    this.providers = providers;
    this.users = users;
    this.identityOf = identityOf;
  }

  /** One live cardholder per (user, provider). KYC data is forwarded upstream and not stored here. */
  async create(userId: string, input: CreateCardholderInput, providerName?: string): Promise<Cardholder> {
    this.users.get(userId);
    const provider = providerName ? this.providers.get(providerName) : this.providers.default();
    if (!this.providers.issuable(provider.name)) throw conflict('channel_disabled', '该发卡渠道已暂停开卡');
    const existing = this.db
      .prepare(`SELECT id FROM cardholders WHERE user_id = ? AND provider = ? AND status != 'DELETED'`)
      .get(userId, provider.name);
    if (existing) throw conflict('cardholder_exists', `User already has a cardholder on ${provider.name}`);

    const upstream = await provider.createCardholder(input);
    const now = nowIso();
    const row: Row = {
      id: randomUUID(),
      user_id: userId,
      provider: provider.name,
      provider_cardholder_id: upstream.providerId,
      type: input.type,
      email: input.email,
      status: upstream.status,
      upgrade_requested_at: null,
      created_at: now,
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO cardholders (id, user_id, provider, provider_cardholder_id, type, email, status, raw_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.user_id, row.provider, row.provider_cardholder_id, row.type, row.email, row.status, upstream.rawStatus, now, now);
    return toCardholder(row);
  }

  /** The user's live cardholder on a channel (default: the default channel), or null. */
  active(userId: string, channel?: string): Cardholder | null {
    const provider = channel ?? this.providers.defaultNameOf();
    return this.listByUser(userId).filter((c) => c.provider === provider && c.status !== 'DELETED').at(-1) ?? null;
  }

  /**
   * Cardholder used for issuing on the default channel, created on demand: INDIVIDUAL from the
   * platform-approved identity when the user passed KYC, otherwise a non-personalized DELEGATE (no KYC).
   */
  async ensureForUser(userId: string, email: string, channel?: string): Promise<Cardholder> {
    const ch = await this.issuingHolder(userId, email, channel);
    // Still under the issuer's review (PENDING / INCOMPLETE): read its current status rather than
    // waiting for the webhook, which may be missing or late.
    if (ch.status === 'PENDING' || ch.status === 'INCOMPLETE') return this.refresh(ch.id).catch(() => this.get(ch.id));
    return ch;
  }

  private async issuingHolder(userId: string, email: string, channel?: string): Promise<Cardholder> {
    const existing = this.active(userId, channel);
    const identity = this.identityOf(userId);
    if (!existing) {
      return this.create(userId, identity ? { type: 'INDIVIDUAL', email, ...toProviderIdentity(identity) } : { type: 'DELEGATE', email }, channel);
    }
    if (existing.type !== 'DELEGATE' || !identity || existing.status === 'DISABLED') return existing;
    // A real-name user still on a non-personalized cardholder: get the upgrade done (or its latest
    // state: the webhook may not have arrived) instead of issuing another non-personalized card.
    let ch = existing;
    if (!ch.upgradeRequestedAt || ch.syncError) {
      await this.syncIdentity(userId);
      ch = this.get(ch.id);
    }
    if (ch.type === 'DELEGATE' && ch.upgradeRequestedAt) ch = await this.refresh(ch.id).catch(() => this.get(ch.id));
    if (ch.type === 'INDIVIDUAL') return ch;
    if (ch.syncError) throw conflict('cardholder_upgrade_failed', `实名信息同步到发卡渠道失败，请联系客服处理（${ch.syncError.slice(0, 400)}）`);
    throw conflict('cardholder_upgrading', '实名信息正在同步到发卡渠道，审核通过后即可开实名卡，请稍后再试');
  }

  /**
   * Push the platform-approved identity to every live DELEGATE cardholder of the user, on every channel
   * (the upstream keeps it DELEGATE, and usable, until its own check passes; cards already issued keep
   * their non-personalized form). Channels without a cardholder get an INDIVIDUAL one on first issue.
   * Failures are recorded per cardholder and returned, never thrown, so one channel cannot block another.
   */
  async syncIdentity(userId: string): Promise<{ cardholder: Cardholder; error?: string }[]> {
    const identity = this.identityOf(userId);
    if (!identity) return [];
    const out: { cardholder: Cardholder; error?: string }[] = [];
    for (const ch of this.listByUser(userId)) {
      if (ch.type !== 'DELEGATE' || ch.status === 'DELETED' || ch.status === 'DISABLED') continue;
      try {
        const upstream = await this.providers.get(ch.provider).updateCardholder(ch.providerCardholderId, { ...toProviderIdentity(identity), type: 'INDIVIDUAL' });
        this.db.prepare('UPDATE cardholders SET upgrade_requested_at = ?, sync_error = NULL WHERE id = ?').run(nowIso(), ch.id);
        out.push({ cardholder: this.saveStatus(ch.id, upstream) });
      } catch (err) {
        const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
        this.db.prepare('UPDATE cardholders SET sync_error = ?, updated_at = ? WHERE id = ?').run(error, nowIso(), ch.id);
        out.push({ cardholder: this.get(ch.id), error });
      }
    }
    return out;
  }

  /**
   * After an approval is revoked: forget the pending upgrade and its error on the user's DELEGATE
   * cardholders, so the next approval syncs from scratch. Cardholders already upgraded upstream stay
   * INDIVIDUAL there (with the identity they were upgraded with).
   */
  resetUpgrade(userId: string): void {
    this.db
      .prepare(`UPDATE cardholders SET upgrade_requested_at = NULL, sync_error = NULL, updated_at = ? WHERE user_id = ? AND type = 'DELEGATE'`)
      .run(nowIso(), userId);
  }

  get(id: string): Cardholder {
    const row = this.db.prepare('SELECT * FROM cardholders WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('Cardholder');
    return toCardholder(row);
  }

  listByUser(userId: string): Cardholder[] {
    return (this.db.prepare('SELECT * FROM cardholders WHERE user_id = ? ORDER BY created_at').all(userId) as unknown as Row[]).map(toCardholder);
  }

  async update(id: string, input: UpdateCardholderInput): Promise<Cardholder> {
    const ch = this.get(id);
    const upstream = await this.providers.get(ch.provider).updateCardholder(ch.providerCardholderId, input);
    return this.saveStatus(ch.id, upstream);
  }

  /** Pull the latest status from upstream (use when a webhook may have been missed). */
  async refresh(id: string): Promise<Cardholder> {
    const ch = this.get(id);
    const upstream = await this.providers.get(ch.provider).getCardholder(ch.providerCardholderId);
    return this.saveStatus(ch.id, upstream);
  }

  /** Called by the webhook pipeline. Returns false when the cardholder is unknown locally. */
  applyStatus(provider: string, providerCardholderId: string, status: CardholderStatus, type?: CardholderType): boolean {
    if (type) {
      this.db
        .prepare('UPDATE cardholders SET type = ?, updated_at = ? WHERE provider = ? AND provider_cardholder_id = ?')
        .run(type, nowIso(), provider, providerCardholderId);
    }
    const res = this.db
      .prepare('UPDATE cardholders SET status = ?, raw_status = ?, updated_at = ? WHERE provider = ? AND provider_cardholder_id = ?')
      .run(status, status, nowIso(), provider, providerCardholderId);
    return Number(res.changes) > 0;
  }

  private saveStatus(id: string, upstream: ProviderCardholder): Cardholder {
    this.db
      .prepare('UPDATE cardholders SET status = ?, raw_status = ?, type = COALESCE(?, type), updated_at = ? WHERE id = ?')
      .run(upstream.status, upstream.rawStatus, upstream.type ?? null, nowIso(), id);
    return this.get(id);
  }
}

/** Platform identity → what an upstream cardholder takes (document images stay on the platform). */
function toProviderIdentity(i: KycIdentity): CardholderIdentity & { mobileNumber?: string } {
  const { identification, ...rest } = i;
  const { frontFileId: _f, backFileId: _b, ...doc } = identification;
  return { ...rest, identification: doc };
}
