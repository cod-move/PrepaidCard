import { randomUUID } from 'node:crypto';
import type { CardholderStatus, CardholderType } from '../domain/types.ts';
import { nowIso, type Db } from '../db/database.ts';
import { conflict, notFound } from '../errors.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { CreateCardholderInput, ProviderCardholder, UpdateCardholderInput } from '../providers/types.ts';
import type { UserService } from './users.ts';

export interface Cardholder {
  id: string;
  userId: string;
  provider: string;
  providerCardholderId: string;
  type: CardholderType;
  email: string;
  status: CardholderStatus;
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
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class CardholderService {
  private readonly db: Db;
  private readonly providers: ProviderRegistry;
  private readonly users: UserService;

  constructor(db: Db, providers: ProviderRegistry, users: UserService) {
    this.db = db;
    this.providers = providers;
    this.users = users;
  }

  /** One live cardholder per (user, provider). KYC data is forwarded upstream and not stored here. */
  async create(userId: string, input: CreateCardholderInput, providerName?: string): Promise<Cardholder> {
    this.users.get(userId);
    const provider = providerName ? this.providers.get(providerName) : this.providers.default();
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
  applyStatus(provider: string, providerCardholderId: string, status: CardholderStatus): boolean {
    const res = this.db
      .prepare('UPDATE cardholders SET status = ?, raw_status = ?, updated_at = ? WHERE provider = ? AND provider_cardholder_id = ?')
      .run(status, status, nowIso(), provider, providerCardholderId);
    return Number(res.changes) > 0;
  }

  private saveStatus(id: string, upstream: ProviderCardholder): Cardholder {
    this.db
      .prepare('UPDATE cardholders SET status = ?, raw_status = ?, updated_at = ? WHERE id = ?')
      .run(upstream.status, upstream.rawStatus, nowIso(), id);
    return this.get(id);
  }
}
