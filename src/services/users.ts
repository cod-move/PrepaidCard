import { randomUUID } from 'node:crypto';
import { nowIso, type Db } from '../db/database.ts';
import { conflict, notFound } from '../errors.ts';

export type UserRole = 'user' | 'admin';

export interface User {
  id: string;
  email: string;
  role: UserRole;
  emailVerified: boolean;
  totpEnabled: boolean;
  /** A second password (二次密码) is set for step-up verification. */
  securityPasswordEnabled: boolean;
  disabled: boolean;
  /** Per-user card limit override; null = platform default. */
  maxCards: number | null;
  /** Per-user single-use card limit override; null = platform default. */
  maxSingleUseCards: number | null;
  createdAt: string;
}

export interface UserRow {
  id: string;
  email: string;
  role: UserRole;
  email_verified_at: string | null;
  disabled_at: string | null;
  totp_secret: string | null;
  security_password_hash?: string | null;
  max_cards: number | null;
  max_single_use_cards: number | null;
  created_at: string;
}

export const toUser = (r: UserRow): User => ({
  id: r.id,
  email: r.email,
  role: r.role ?? 'user',
  emailVerified: Boolean(r.email_verified_at),
  totpEnabled: Boolean(r.totp_secret),
  securityPasswordEnabled: Boolean(r.security_password_hash),
  disabled: Boolean(r.disabled_at),
  maxCards: r.max_cards ?? null,
  maxSingleUseCards: r.max_single_use_cards ?? null,
  createdAt: r.created_at,
});

export class UserService {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async create(email: string): Promise<User> {
    const normalized = email.trim().toLowerCase();
    if (await this.db.prepare('SELECT 1 FROM users WHERE email = ?').get(normalized)) {
      throw conflict('email_taken', 'A user with this email already exists');
    }
    const id = randomUUID();
    await this.db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)').run(id, normalized, nowIso());
    return this.get(id);
  }

  async get(id: string): Promise<User> {
    const row = await this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    if (!row) throw notFound('User');
    return toUser(row);
  }

  async findByEmail(email: string): Promise<User | undefined> {
    const row = await this.db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase()) as UserRow | undefined;
    return row ? toUser(row) : undefined;
  }

  async search(q: string | undefined, limit: number, offset: number): Promise<{ items: User[]; total: number }> {
    const where = q ? 'WHERE email ILIKE ?' : '';
    const args = q ? [`%${q.trim().toLowerCase()}%`] : [];
    const total = Number((await this.db.prepare(`SELECT COUNT(*) AS n FROM users ${where}`).get(...args) as { n: number }).n);
    const rows = await this.db.prepare(`SELECT * FROM users ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as unknown as UserRow[];
    return { items: rows.map(toUser), total };
  }

  async setDisabled(id: string, disabled: boolean): Promise<User> {
    await this.get(id);
    await this.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? nowIso() : null, id);
    if (disabled) await this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    return this.get(id);
  }

  /** undefined leaves a limit as is; null falls back to the platform default. */
  async setMaxCards(id: string, limits: { regular?: number | null; singleUse?: number | null }): Promise<User> {
    await this.get(id);
    if (limits.regular !== undefined) await this.db.prepare('UPDATE users SET max_cards = ? WHERE id = ?').run(limits.regular, id);
    if (limits.singleUse !== undefined) await this.db.prepare('UPDATE users SET max_single_use_cards = ? WHERE id = ?').run(limits.singleUse, id);
    return this.get(id);
  }

  async setRole(id: string, role: UserRole): Promise<void> {
    await this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  }
}
