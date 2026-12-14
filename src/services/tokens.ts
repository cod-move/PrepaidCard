// One-time secrets: long random link tokens (email verification, password reset) and short numeric
// OTP codes (step-up). Only sha256 hashes are stored; every token is single-use and expires.

import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { nowIso, type Db } from '../db/database.ts';

export type TokenPurpose = 'verify_email' | 'reset_password' | 'step_up';

const OTP_MAX_ATTEMPTS = 5;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
// OTP codes are scoped to the user so equal codes across users never collide.
const otpHash = (userId: string, purpose: TokenPurpose, code: string) => hash(`otp:${purpose}:${userId}:${code}`);

export class TokenService {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Issues a URL-safe link token. Any earlier unused token for the same purpose is revoked. */
  async issueLinkToken(userId: string, purpose: TokenPurpose, ttlMs: number): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.store(userId, purpose, hash(`link:${purpose}:${token}`), ttlMs);
    return token;
  }

  /** Consumes a link token; returns the user id or undefined if invalid/expired/used. */
  async consumeLinkToken(purpose: TokenPurpose, token: string): Promise<string | undefined> {
    const row = await this.db
      .prepare('SELECT id, user_id, expires_at, used_at FROM auth_tokens WHERE token_hash = ? AND purpose = ?')
      .get(hash(`link:${purpose}:${token}`), purpose) as { id: string; user_id: string; expires_at: string; used_at: string | null } | undefined;
    if (!row || row.used_at || row.expires_at < nowIso()) return undefined;
    const res = await this.db.prepare('UPDATE auth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(nowIso(), row.id);
    return Number(res.changes) === 1 ? row.user_id : undefined;
  }

  /** Issues a 6-digit code. Earlier unused codes for the same purpose are revoked. */
  async issueOtp(userId: string, purpose: TokenPurpose, ttlMs: number): Promise<string> {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.store(userId, purpose, otpHash(userId, purpose, code), ttlMs);
    return code;
  }

  /**
   * Verifies the user's latest live OTP. Wrong guesses count against it; after 5 the code is burned.
   */
  async verifyOtp(userId: string, purpose: TokenPurpose, code: string): Promise<'ok' | 'invalid' | 'expired' | 'locked'> {
    const row = await this.db
      .prepare(
        `SELECT id, token_hash, expires_at, attempts FROM auth_tokens
         WHERE user_id = ? AND purpose = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      )
      .get(userId, purpose) as { id: string; token_hash: string; expires_at: string; attempts: number } | undefined;
    if (!row || row.expires_at < nowIso()) return 'expired';
    if (row.attempts >= OTP_MAX_ATTEMPTS) return 'locked';
    if (row.token_hash !== otpHash(userId, purpose, code)) {
      await this.db.prepare('UPDATE auth_tokens SET attempts = attempts + 1 WHERE id = ?').run(row.id);
      return row.attempts + 1 >= OTP_MAX_ATTEMPTS ? 'locked' : 'invalid';
    }
    await this.db.prepare('UPDATE auth_tokens SET used_at = ? WHERE id = ?').run(nowIso(), row.id);
    return 'ok';
  }

  async revokeAll(userId: string, purpose: TokenPurpose): Promise<void> {
    await this.db.prepare('UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL').run(nowIso(), userId, purpose);
  }

  private async store(userId: string, purpose: TokenPurpose, tokenHash: string, ttlMs: number): Promise<void> {
    const now = Date.now();
    await this.revokeAll(userId, purpose);
    await this.db
      .prepare('INSERT INTO auth_tokens (id, token_hash, user_id, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), tokenHash, userId, purpose, new Date(now + ttlMs).toISOString(), new Date(now).toISOString());
    // housekeeping
    await this.db.prepare('DELETE FROM auth_tokens WHERE expires_at < ?').run(new Date(now - 7 * 86_400_000).toISOString());
  }
}
