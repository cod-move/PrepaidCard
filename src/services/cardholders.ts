import { randomUUID } from 'node:crypto';
import type { CardholderStatus, CardholderType } from '../domain/types.ts';
import { nowIso, type Db } from '../db/database.ts';
import { AppError, conflict, notFound } from '../errors.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { CardholderIdentity, CardholderPolicy, CreateCardholderInput, IssuerRequest, ProviderCardholder, UpdateCardholderInput } from '../providers/types.ts';
import type { KycIdentity } from './kyc.ts';

type IdImage = { kind: 'ID_FRONT' | 'ID_BACK'; mime: string; data: Buffer };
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

/**
 * Where the issuer stands on a platform-approved identity (default channel). Platform approval is
 * only the first step: the issuer runs its own checks and may ask for more (e.g. a liveness check).
 *   NOT_STARTED      no cardholder on the channel yet
 *   REVIEW           sent; the issuer is checking it
 *   ACTION_REQUIRED  the issuer needs something from the user (see requests)
 *   READY            verified: real-name cards can be issued
 *   FAILED           the identity could not be sent (see error)
 *   DISABLED         the issuer disabled the cardholder
 */
export interface IssuerVerification {
  /** NOT_REQUIRED: the default channel only issues non-personalized (DELEGATE) cards. */
  status: 'NOT_STARTED' | 'NOT_REQUIRED' | 'REVIEW' | 'ACTION_REQUIRED' | 'READY' | 'FAILED' | 'DISABLED';
  provider: string;
  /** Open liveness check link, when the issuer asked for one. */
  liveness?: { url: string; status: string; expiresAt?: string };
  /** Titles of other open questions (documents etc.), handled by support. */
  questions?: string[];
  error?: string;
}

/** Issuer requests are looked up at most this often per user (the user's pages poll /me). */
const ISSUER_CACHE_MS = 60_000;

export class CardholderService {
  private readonly issuerCache = new Map<string, { at: number; value: IssuerVerification }>();
  private readonly db: Db;
  private readonly providers: ProviderRegistry;
  private readonly users: UserService;
  /** Platform KYC: the user's approved identity, or null. */
  private readonly identityOf: (userId: string) => Promise<KycIdentity | null>;
  private readonly imagesOf: (userId: string) => Promise<IdImage[]>;

  constructor(
    db: Db,
    providers: ProviderRegistry,
    users: UserService,
    identityOf: (userId: string) => Promise<KycIdentity | null> = async () => null,
    /** The approved KYC's ID document images, uploaded to issuers that take them with the identity. */
    imagesOf: (userId: string) => Promise<IdImage[]> = async () => [],
  ) {
    this.db = db;
    this.providers = providers;
    this.users = users;
    this.identityOf = identityOf;
    this.imagesOf = imagesOf;
  }

  /**
   * The approved identity as a channel takes it. Channels that take ID images (uploadIdentityDocument) get
   * the front and back uploaded first and their file ids in identification; a failed upload throws, so the
   * sync is recorded as failed and can be resent.
   */
  private async providerIdentity(userId: string, identity: KycIdentity, channel: string): Promise<CardholderIdentity & { mobileNumber?: string }> {
    const out = toProviderIdentity(identity);
    const provider = this.providers.get(channel);
    if (!provider.uploadIdentityDocument || !out.identification) return out;
    const ids: { frontFileId?: string; backFileId?: string } = {};
    for (const img of await this.imagesOf(userId)) {
      const side = img.kind === 'ID_FRONT' ? 'FRONT' : 'BACK';
      const fileId = await provider.uploadIdentityDocument({ side, mime: img.mime, data: img.data });
      if (fileId) ids[side === 'FRONT' ? 'frontFileId' : 'backFileId'] = fileId;
    }
    return { ...out, identification: { ...out.identification, ...ids } };
  }

  /** Local view only (no upstream call). */
  async issuerState(userId: string): Promise<IssuerVerification> {
    const provider = this.providers.defaultNameOf();
    if (this.policyOf(provider) === 'DELEGATE') return { status: 'NOT_REQUIRED', provider };
    const ch = await this.active(userId);
    if (!ch) return { status: 'NOT_STARTED', provider };
    if (ch.status === 'DISABLED') return { status: 'DISABLED', provider };
    if (ch.syncError) return { status: 'FAILED', provider, error: ch.syncError };
    if (ch.type === 'INDIVIDUAL' && ch.status === 'READY') return { status: 'READY', provider };
    return { status: 'REVIEW', provider };
  }

  /**
   * Issuer verification with the cardholder's current status and open requests read from upstream
   * (cached for a minute unless fresh). Upstream failures fall back to the local view.
   */
  async issuerVerification(userId: string, opts: { fresh?: boolean } = {}): Promise<IssuerVerification> {
    const local = await this.issuerState(userId);
    if (local.status !== 'REVIEW') return local;
    const hit = this.issuerCache.get(userId);
    if (!opts.fresh && hit && Date.now() - hit.at < ISSUER_CACHE_MS) return hit.value;
    const ch = (await this.active(userId))!;
    await this.refresh(ch.id).catch(() => undefined);
    let value = await this.issuerState(userId);
    const provider = this.providers.get(ch.provider);
    if (value.status === 'REVIEW' && provider.listCardholderRequests) {
      const requests = await provider.listCardholderRequests(ch.providerCardholderId).catch(() => [] as IssuerRequest[]);
      value = { ...value, ...fromRequests(requests) };
    }
    this.issuerCache.set(userId, { at: Date.now(), value });
    return value;
  }

  /**
   * Right after the platform approves an identity: send it to the default channel so the issuer's own
   * check starts now, not on the first card (create an INDIVIDUAL cardholder, or upgrade the DELEGATE).
   * Never throws; returns the error text instead.
   */
  async startVerification(userId: string, email: string, opts: { resend?: boolean } = {}): Promise<{ cardholder?: Cardholder; error?: string }[]> {
    this.issuerCache.delete(userId);
    const identity = await this.identityOf(userId);
    if (!identity) return [];
    const out: { cardholder?: Cardholder; error?: string }[] = [];
    if (!await this.active(userId) && this.policyOf() !== 'DELEGATE') {
      try {
        out.push({ cardholder: await this.create(userId, { type: 'INDIVIDUAL', email, ...await this.providerIdentity(userId, identity, this.providers.defaultNameOf()) }) });
      } catch (err) {
        out.push({ error: (err instanceof Error ? err.message : String(err)).slice(0, 500) });
      }
    }
    return [...out, ...(await this.syncIdentity(userId, opts))];
  }

  /** Cardholder type a channel creates (default: the default channel). */
  policyOf(channel?: string): CardholderPolicy {
    const name = channel ?? this.providers.defaultNameOf();
    return (this.providers.has(name) && this.providers.get(name).cardholderPolicy) || 'AUTO';
  }

  /** One live cardholder per (user, provider). KYC data is forwarded upstream and not stored here. */
  async create(userId: string, input: CreateCardholderInput, providerName?: string): Promise<Cardholder> {
    await this.users.get(userId);
    const provider = providerName ? this.providers.get(providerName) : this.providers.default();
    if (!this.providers.issuable(provider.name)) throw conflict('channel_disabled', '该发卡渠道已暂停开卡');
    const existing = await this.db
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
    await this.db
      .prepare(
        `INSERT INTO cardholders (id, user_id, provider, provider_cardholder_id, type, email, status, raw_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.user_id, row.provider, row.provider_cardholder_id, row.type, row.email, row.status, upstream.rawStatus, now, now);
    return toCardholder(row);
  }

  /** The user's live cardholder on a channel (default: the default channel), or null. */
  async active(userId: string, channel?: string): Promise<Cardholder | null> {
    const provider = channel ?? this.providers.defaultNameOf();
    return (await this.listByUser(userId)).filter((c) => c.provider === provider && c.status !== 'DELETED').at(-1) ?? null;
  }

  /**
   * Cardholder used for issuing on the default channel, created on demand: INDIVIDUAL from the
   * platform-approved identity when the user passed KYC, otherwise a non-personalized DELEGATE (no KYC).
   * The channel's cardholder policy can pin the type: DELEGATE only, or INDIVIDUAL only (KYC first).
   */
  async ensureForUser(userId: string, email: string, channel?: string): Promise<Cardholder> {
    const ch = await this.issuingHolder(userId, email, channel);
    // Still under the issuer's review (PENDING / INCOMPLETE): read its current status rather than
    // waiting for the webhook, which may be missing or late.
    if (ch.status === 'PENDING' || ch.status === 'INCOMPLETE') return this.refresh(ch.id).catch(() => this.get(ch.id));
    return ch;
  }

  private async issuingHolder(userId: string, email: string, channel?: string): Promise<Cardholder> {
    const policy = this.policyOf(channel);
    const existing = await this.active(userId, channel);
    const identity = await this.identityOf(userId);
    if (policy === 'INDIVIDUAL' && !identity) throw new AppError(403, 'kyc_required', '该发卡渠道只开实名卡，请先完成实名认证');
    if (!existing) {
      return this.create(
        userId,
        identity && policy !== 'DELEGATE'
          ? { type: 'INDIVIDUAL', email, ...await this.providerIdentity(userId, identity, channel ?? this.providers.defaultNameOf()) }
          : { type: 'DELEGATE', email },
        channel,
      );
    }
    if (policy === 'DELEGATE' || existing.type !== 'DELEGATE' || !identity || existing.status === 'DISABLED') return existing;
    // A real-name user still on a non-personalized cardholder: get the upgrade done (or its latest
    // state: the webhook may not have arrived) instead of issuing another non-personalized card.
    let ch = existing;
    if (!ch.upgradeRequestedAt || ch.syncError) {
      await this.syncIdentity(userId);
      ch = await this.get(ch.id);
    }
    if (ch.type === 'DELEGATE' && ch.upgradeRequestedAt) ch = await this.refresh(ch.id).catch(() => this.get(ch.id));
    if (ch.type === 'INDIVIDUAL') return ch;
    if (ch.syncError) throw conflict('cardholder_upgrade_failed', `实名信息同步到发卡渠道失败，请联系客服处理（${ch.syncError.slice(0, 400)}）`);
    throw conflict('cardholder_upgrading', '实名信息正在同步到发卡渠道，审核通过后即可开实名卡，请稍后再试');
  }

  /**
   * Push the platform-approved identity to every live DELEGATE cardholder of the user, on every channel
   * except those pinned to DELEGATE
   * (the upstream keeps it DELEGATE, and usable, until its own check passes; cards already issued keep
   * their non-personalized form). Channels without a cardholder get an INDIVIDUAL one on first issue.
   * Failures are recorded per cardholder and returned, never thrown, so one channel cannot block another.
   */
  /**
   * Push the approved identity to the user's DELEGATE cardholders (upgrade to INDIVIDUAL). With resend (the
   * admin's "重新提交到渠道"), also to INDIVIDUAL cardholders the issuer marked INCOMPLETE or whose last sync failed.
   */
  async syncIdentity(userId: string, opts: { resend?: boolean } = {}): Promise<{ cardholder: Cardholder; error?: string }[]> {
    const identity = await this.identityOf(userId);
    if (!identity) return [];
    const out: { cardholder: Cardholder; error?: string }[] = [];
    for (const ch of await this.listByUser(userId)) {
      if (ch.status === 'DELETED' || ch.status === 'DISABLED' || this.policyOf(ch.provider) === 'DELEGATE') continue;
      const retry = opts.resend && ch.type === 'INDIVIDUAL' && (ch.status === 'INCOMPLETE' || Boolean(ch.syncError));
      if (ch.type !== 'DELEGATE' && !retry) continue;
      try {
        const upstream = await this.providers.get(ch.provider).updateCardholder(ch.providerCardholderId, { ...await this.providerIdentity(userId, identity, ch.provider), type: 'INDIVIDUAL' });
        await this.db.prepare('UPDATE cardholders SET upgrade_requested_at = ?, sync_error = NULL WHERE id = ?').run(nowIso(), ch.id);
        out.push({ cardholder: await this.saveStatus(ch.id, upstream) });
      } catch (err) {
        const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
        await this.db.prepare('UPDATE cardholders SET sync_error = ?, updated_at = ? WHERE id = ?').run(error, nowIso(), ch.id);
        out.push({ cardholder: await this.get(ch.id), error });
      }
    }
    return out;
  }

  /**
   * After an approval is revoked: forget the pending upgrade and its error on the user's DELEGATE
   * cardholders, so the next approval syncs from scratch. Cardholders already upgraded upstream stay
   * INDIVIDUAL there (with the identity they were upgraded with).
   */
  async resetUpgrade(userId: string): Promise<void> {
    await this.db
      .prepare(`UPDATE cardholders SET upgrade_requested_at = NULL, sync_error = NULL, updated_at = ? WHERE user_id = ? AND type = 'DELEGATE'`)
      .run(nowIso(), userId);
  }

  /**
   * For importing a card opened at the issuer directly: which of the user's cardholders it belongs to.
   * Its upstream cardholder must be the user's (or nobody's yet, if the user has none on that channel, in
   * which case it becomes theirs). preview: only check, write nothing. Returns whether it is new here.
   */
  async adopt(userId: string, provider: string, providerCardholderId: string, opts: { preview?: boolean } = {}): Promise<{ cardholder: Cardholder | null; adopted: boolean }> {
    const known = await this.db
      .prepare('SELECT * FROM cardholders WHERE provider = ? AND provider_cardholder_id = ?')
      .get(provider, providerCardholderId) as Row | undefined;
    if (known) {
      if (known.user_id !== userId) throw conflict('cardholder_other_user', '这张卡的持卡人属于平台上的另一个用户，不能导入到这个账号');
      if (known.status === 'DELETED') throw conflict('cardholder_deleted', '这张卡的持卡人在平台上已删除');
      return { cardholder: toCardholder(known), adopted: false };
    }
    const mine = await this.active(userId, provider);
    if (mine) {
      throw conflict(
        'cardholder_mismatch',
        `这张卡的持卡人（${providerCardholderId}）和该用户在渠道 ${provider} 上的持卡人（${mine.providerCardholderId}）不是同一个，不能导入`,
      );
    }
    const upstream = await this.providers.get(provider).getCardholder(providerCardholderId);
    if (opts.preview) return { cardholder: null, adopted: true };
    const user = await this.users.get(userId);
    const now = nowIso();
    const id = randomUUID();
    await this.db
      .prepare(
        `INSERT INTO cardholders (id, user_id, provider, provider_cardholder_id, type, email, status, raw_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, provider, providerCardholderId, upstream.type ?? 'DELEGATE', user.email, upstream.status, upstream.rawStatus, now, now);
    this.issuerCache.delete(userId);
    return { cardholder: await this.get(id), adopted: true };
  }

  async get(id: string): Promise<Cardholder> {
    const row = await this.db.prepare('SELECT * FROM cardholders WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('Cardholder');
    return toCardholder(row);
  }

  async listByUser(userId: string): Promise<Cardholder[]> {
    return (await this.db.prepare('SELECT * FROM cardholders WHERE user_id = ? ORDER BY created_at').all(userId) as unknown as Row[]).map(toCardholder);
  }

  async update(id: string, input: UpdateCardholderInput): Promise<Cardholder> {
    const ch = await this.get(id);
    const upstream = await this.providers.get(ch.provider).updateCardholder(ch.providerCardholderId, input);
    return this.saveStatus(ch.id, upstream);
  }

  /** Pull the latest status from upstream (use when a webhook may have been missed). */
  async refresh(id: string): Promise<Cardholder> {
    const ch = await this.get(id);
    const upstream = await this.providers.get(ch.provider).getCardholder(ch.providerCardholderId);
    return this.saveStatus(ch.id, upstream);
  }

  /** Called by the webhook pipeline. Returns false when the cardholder is unknown locally. */
  async applyStatus(provider: string, providerCardholderId: string, status: CardholderStatus, type?: CardholderType): Promise<boolean> {
    this.issuerCache.clear();
    if (type) {
      await this.db
        .prepare('UPDATE cardholders SET type = ?, updated_at = ? WHERE provider = ? AND provider_cardholder_id = ?')
        .run(type, nowIso(), provider, providerCardholderId);
    }
    const res = await this.db
      .prepare('UPDATE cardholders SET status = ?, raw_status = ?, updated_at = ? WHERE provider = ? AND provider_cardholder_id = ?')
      .run(status, status, nowIso(), provider, providerCardholderId);
    return Number(res.changes) > 0;
  }

  private async saveStatus(id: string, upstream: ProviderCardholder): Promise<Cardholder> {
    this.issuerCache.delete((await this.get(id)).userId);
    await this.db
      .prepare('UPDATE cardholders SET status = ?, raw_status = ?, type = COALESCE(?, type), updated_at = ? WHERE id = ?')
      .run(upstream.status, upstream.rawStatus, upstream.type ?? null, nowIso(), id);
    return this.get(id);
  }
}

/** Open issuer requests → verification fields. A pending liveness check comes first. */
function fromRequests(requests: IssuerRequest[]): Partial<IssuerVerification> {
  const open = requests.filter((r) => r.status === 'ACTION_REQUIRED');
  if (!open.length) return {};
  const questions = open.flatMap((r) => r.questions.filter((q) => !q.answered).map((q) => ({ ...q, expiresAt: r.expiresAt })));
  const live = questions.find((q) => q.liveness?.url);
  return {
    status: 'ACTION_REQUIRED',
    ...(live ? { liveness: { url: live.liveness!.url!, status: live.liveness!.status, ...(live.expiresAt ? { expiresAt: live.expiresAt } : {}) } } : {}),
    questions: questions.filter((q) => !q.liveness).map((q) => q.title),
  };
}

/** Platform identity → what an upstream cardholder takes (images are added by providerIdentity). */
function toProviderIdentity(i: KycIdentity): CardholderIdentity & { mobileNumber?: string } {
  const { identification, ...rest } = i;
  const { frontFileId: _f, backFileId: _b, ...doc } = identification;
  return { ...rest, identification: doc };
}
