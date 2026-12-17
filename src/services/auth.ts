// End-user authentication: email + password, sessions, email verification, password reset,
// and step-up verification for sensitive actions: an authenticator (TOTP), a second password (二次密码)
// or a 6-digit email code; the user may switch between the ones available to them.

import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import QRCode from 'qrcode';
import { nowIso, type Db } from '../db/database.ts';
import { AppError } from '../errors.ts';
import { tr } from '../i18n/index.ts';
import type { RateLimiter } from '../security/rateLimit.ts';
import type { SecretBox } from '../security/secretBox.ts';
import { generateTotpSecret, otpauthUri, verifyTotp } from '../security/totp.ts';
import type { Mailer } from './mailer.ts';
import type { TokenService } from './tokens.ts';
import type { User, UserService } from './users.ts';

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } satisfies ScryptOptions;
const KEY_LEN = 32;
export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
export const STEP_UP_TTL_MS = 5 * 60_000;
const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60_000;
const RESET_TTL_MS = 60 * 60_000;
const STEP_UP_CODE_TTL_MS = 10 * 60_000;
const MIN = 60_000;

function scrypt(password: string, salt: Buffer, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(password, salt, KEY_LEN, opts, (err, key) => (err ? reject(err) : resolve(key))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export function validatePassword(pw: string): void {
  if (pw.length < 8) throw new AppError(400, 'weak_password', '密码至少 8 位');
  if (pw.length > 128) throw new AppError(400, 'weak_password', '密码过长');
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw new AppError(400, 'weak_password', '密码需同时包含字母和数字');
}

export type StepUpMethod = 'totp' | 'security_password' | 'email';

/** Second password: 6–64 characters (a 6-digit PIN is fine), different from the login password. */
export function validateSecurityPassword(pw: string): void {
  if (pw.length < 6) throw new AppError(400, 'weak_security_password', '二次密码至少 6 位');
  if (pw.length > 64) throw new AppError(400, 'weak_security_password', '二次密码过长');
  if (/^(\d)\1+$/.test(pw) || '0123456789'.includes(pw) || '9876543210'.includes(pw)) {
    throw new AppError(400, 'weak_security_password', '二次密码太简单，请不要使用连续或重复的数字');
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const invalidCredentials = () => new AppError(401, 'invalid_credentials', '邮箱或密码错误');
export const maskEmail = (e: string) => e.replace(/^(.)(.*)(@.*)$/, (_m, a: string, b: string, c: string) => `${a}${'*'.repeat(Math.min(b.length, 6))}${c}`);

let dummyHash: Promise<string> | undefined;

export interface AuthDeps {
  db: Db;
  users: UserService;
  tokens: TokenService;
  mailer: Mailer;
  box: SecretBox;
  limiter: RateLimiter;
  /** e.g. http://localhost:3000 — used to build links in emails. */
  publicBaseUrl: string;
  /** Site name in email subjects and the authenticator label (may change at runtime). */
  appName?: string | (() => string);
  /** Dev tools on: mail that is not delivered can still be read in the local outbox, so email codes work. */
  devOutbox?: boolean;
}

/** Why step-up falls back to the login password. */
export type PasswordStepUpReason = 'mail_unavailable' | 'mail_failed';

export interface SessionInfo {
  user: User;
  elevatedUntil: string | null;
}

export class AuthService {
  private readonly d: AuthDeps;
  private readonly appName: () => string;

  constructor(deps: AuthDeps) {
    this.d = deps;
    const name = deps.appName ?? 'VCard';
    this.appName = typeof name === 'function' ? name : () => name;
  }

  // ---------------- registration & login ----------------

  async register(email: string, password: string, ip: string): Promise<{ user: User; token: string }> {
    this.d.limiter.hit(`register:${ip}`, 10, 60 * MIN);
    validatePassword(password);
    const hash = await hashPassword(password);
    const user = await this.d.users.create(email);
    await this.d.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    await this.sendVerificationEmail(user);
    return { user, token: await this.createSession(user.id) };
  }

  async login(email: string, password: string, ip: string): Promise<{ user: User; token: string }> {
    const norm = email.trim().toLowerCase();
    this.d.limiter.hit(`login:${ip}:${norm}`, 10, 15 * MIN);
    this.d.limiter.hit(`login:${ip}`, 50, 15 * MIN);
    const row = await this.d.db
      .prepare('SELECT id, password_hash, disabled_at FROM users WHERE email = ?')
      .get(norm) as { id: string; password_hash: string | null; disabled_at: string | null } | undefined;
    if (!row?.password_hash) {
      dummyHash ??= hashPassword('timing-equaliser1');
      await verifyPassword(password, await dummyHash);
      throw invalidCredentials();
    }
    if (!(await verifyPassword(password, row.password_hash))) throw invalidCredentials();
    if (row.disabled_at) throw new AppError(403, 'account_disabled', '账户已被停用，请联系客服');
    this.d.limiter.reset(`login:${ip}:${norm}`);
    return { user: await this.d.users.get(row.id), token: await this.createSession(row.id) };
  }

  /** Returns the session's user for a valid, unexpired token of an enabled account. */
  async authenticate(token: string | undefined): Promise<SessionInfo | undefined> {
    if (!token) return undefined;
    const row = await this.d.db
      .prepare('SELECT user_id, expires_at, elevated_until FROM sessions WHERE token_hash = ?')
      .get(sha256(token)) as { user_id: string; expires_at: string; elevated_until: string | null } | undefined;
    if (!row) return undefined;
    if (row.expires_at < nowIso()) {
      await this.d.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
      return undefined;
    }
    const user = await this.d.users.get(row.user_id);
    if (user.disabled) return undefined;
    const elevated = row.elevated_until && row.elevated_until > nowIso() ? row.elevated_until : null;
    return { user, elevatedUntil: elevated };
  }

  async logout(token: string | undefined): Promise<void> {
    if (token) await this.d.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  private async createSession(userId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    await this.d.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), userId, new Date(now + SESSION_TTL_MS).toISOString(), new Date(now).toISOString());
    await this.d.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date(now).toISOString());
    return token;
  }

  // ---------------- email verification ----------------

  async sendVerificationEmail(user: User): Promise<void> {
    if (user.emailVerified) return;
    this.d.limiter.hit(`verify-mail:${user.id}`, 5, 60 * MIN);
    const token = await this.d.tokens.issueLinkToken(user.id, 'verify_email', VERIFY_EMAIL_TTL_MS);
    await this.d.mailer.send({
      to: user.email,
      userId: user.id,
      purpose: 'verify_email',
      subject: tr('【{0}】请验证你的邮箱', [this.appName()]),
      text: tr('你好，\n\n请点击以下链接完成邮箱验证（24 小时内有效）：\n{0}\n\n如果不是你本人注册，请忽略此邮件。', [`${this.d.publicBaseUrl}/#/verify-email?token=${token}`]),
    });
  }

  async verifyEmail(token: string): Promise<User> {
    const userId = await this.d.tokens.consumeLinkToken('verify_email', token);
    if (!userId) throw new AppError(400, 'invalid_token', '验证链接无效或已过期，请重新发送');
    await this.d.db.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?').run(nowIso(), userId);
    return this.d.users.get(userId);
  }

  // ---------------- password reset ----------------

  /** Always resolves the same way whether or not the email exists (no account enumeration). */
  async requestPasswordReset(email: string, ip: string): Promise<void> {
    const norm = email.trim().toLowerCase();
    this.d.limiter.hit(`reset:${ip}`, 20, 60 * MIN);
    this.d.limiter.hit(`reset:${norm}`, 5, 60 * MIN);
    const row = await this.d.db.prepare('SELECT id, password_hash, disabled_at FROM users WHERE email = ?').get(norm) as
      | { id: string; password_hash: string | null; disabled_at: string | null }
      | undefined;
    if (!row?.password_hash || row.disabled_at) return;
    const token = await this.d.tokens.issueLinkToken(row.id, 'reset_password', RESET_TTL_MS);
    await this.d.mailer.send({
      to: norm,
      userId: row.id,
      purpose: 'reset_password',
      subject: tr('【{0}】重置密码', [this.appName()]),
      text: tr('你好，\n\n我们收到了重置密码的请求。请点击以下链接设置新密码（1 小时内有效）：\n{0}\n\n如果不是你本人操作，请忽略此邮件，你的密码不会被更改。', [`${this.d.publicBaseUrl}/#/reset-password?token=${token}`]),
    });
  }

  /** Sets the new password, signs out every device, and returns a fresh session. */
  async resetPassword(token: string, newPassword: string): Promise<{ user: User; token: string }> {
    validatePassword(newPassword);
    const userId = await this.d.tokens.consumeLinkToken('reset_password', token);
    if (!userId) throw new AppError(400, 'invalid_token', '重置链接无效或已过期，请重新申请');
    const hash = await hashPassword(newPassword);
    await this.d.db
      .prepare('UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?')
      .run(hash, nowIso(), userId);
    await this.d.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    const user = await this.d.users.get(userId);
    await this.d.mailer.send({
      to: user.email, userId, purpose: 'password_changed', subject: tr('【{0}】你的密码已修改', [this.appName()]),
      text: tr('你的账户密码刚刚被重置，所有设备已退出登录。如果不是你本人操作，请立即联系客服。'),
    });
    return { user, token: await this.createSession(userId) };
  }

  // ---------------- step-up (second factor) ----------------

  /** Users whose step-up email just failed to send: they may use their password instead (until the time). */
  private readonly mailFailedUntil = new Map<string, number>();

  /**
   * Without an authenticator, step-up needs an email code. When email cannot reach the user (no SMTP
   * configured, or the send just failed) the login password is accepted instead; otherwise an admin
   * could never get the code needed to save the SMTP settings in the first place.
   */
  passwordStepUp(user: User): PasswordStepUpReason | null {
    if (user.totpEnabled || user.securityPasswordEnabled) return null;
    if (!this.d.mailer.delivers && !this.d.devOutbox) return 'mail_unavailable';
    return (this.mailFailedUntil.get(user.id) ?? 0) > Date.now() ? 'mail_failed' : null;
  }

  /**
   * Starts step-up with the method the user asked for, else the most convenient one they have:
   * authenticator, then second password, then an email code. `methods` lists all they may switch to.
   */
  async startStepUp(
    user: User,
    preferred?: StepUpMethod,
  ): Promise<({ method: 'totp' | 'security_password' } | { method: 'email'; destination: string } | { method: 'password'; reason: PasswordStepUpReason }) & { methods: StepUpMethod[] }> {
    const mail = this.d.mailer.delivers || Boolean(this.d.devOutbox);
    const methods: StepUpMethod[] = [
      ...(user.totpEnabled ? ['totp' as const] : []),
      ...(user.securityPasswordEnabled ? ['security_password' as const] : []),
      ...(mail ? ['email' as const] : []),
    ];
    const method = preferred && methods.includes(preferred) ? preferred : methods[0];
    if (method === 'totp' || method === 'security_password') return { method, methods };
    if (!mail) return { method: 'password', reason: 'mail_unavailable', methods };
    return { ...(await this.sendStepUpCode(user)), methods };
  }

  private async sendStepUpCode(user: User): Promise<{ method: 'email'; destination: string } | { method: 'password'; reason: PasswordStepUpReason }> {
    this.d.limiter.hit(`stepup-send:${user.id}`, 5, 15 * MIN);
    const code = await this.d.tokens.issueOtp(user.id, 'step_up', STEP_UP_CODE_TTL_MS);
    const status = await this.d.mailer.send({
      to: user.email,
      userId: user.id,
      purpose: 'step_up',
      subject: tr('【{0}】安全验证码 {1}', [this.appName(), code]),
      text: tr('你的安全验证码是：{0}\n\n10 分钟内有效。我们不会以任何方式向你索要验证码，请勿告诉他人。', [code]),
    });
    if (status === 'FAILED') {
      this.mailFailedUntil.set(user.id, Date.now() + STEP_UP_CODE_TTL_MS);
      return { method: 'password', reason: 'mail_failed' };
    }
    this.mailFailedUntil.delete(user.id);
    return { method: 'email', destination: maskEmail(user.email) };
  }

  /** Step-up with the login password; only while passwordStepUp() allows it. */
  async verifyStepUpPassword(user: User, sessionToken: string, password: string): Promise<{ elevatedUntil: string }> {
    this.d.limiter.hit(`stepup-verify:${user.id}`, 10, 15 * MIN);
    if (!this.passwordStepUp(user)) throw new AppError(400, 'password_step_up_unavailable', '请使用验证码完成验证');
    const row = await this.d.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as { password_hash: string | null } | undefined;
    if (!row?.password_hash || !(await verifyPassword(password, row.password_hash))) throw new AppError(400, 'invalid_password', '密码错误');
    return this.elevate(sessionToken);
  }

  /** Step-up with the second password. */
  async verifyStepUpSecurityPassword(user: User, sessionToken: string, password: string): Promise<{ elevatedUntil: string }> {
    this.d.limiter.hit(`stepup-verify:${user.id}`, 10, 15 * MIN);
    const row = await this.d.db.prepare('SELECT security_password_hash FROM users WHERE id = ?').get(user.id) as { security_password_hash: string | null } | undefined;
    if (!row?.security_password_hash) throw new AppError(400, 'security_password_not_set', '尚未设置二次密码');
    if (!(await verifyPassword(password, row.security_password_hash))) throw new AppError(400, 'invalid_security_password', '二次密码错误');
    return this.elevate(sessionToken);
  }

  /**
   * Verifies a 6-digit code and elevates the current session for STEP_UP_TTL_MS. The code is the
   * authenticator's unless the user chose the email code (or has no authenticator).
   */
  async verifyStepUp(user: User, sessionToken: string, code: string, method?: 'totp' | 'email'): Promise<{ elevatedUntil: string }> {
    this.d.limiter.hit(`stepup-verify:${user.id}`, 10, 15 * MIN);
    const clean = code.replace(/\s/g, '');
    if (user.totpEnabled && method !== 'email') {
      await this.checkTotp(user.id, clean, 'totp_secret');
    } else {
      const r = await this.d.tokens.verifyOtp(user.id, 'step_up', clean);
      if (r === 'expired') throw new AppError(400, 'code_expired', '验证码已过期，请重新获取');
      if (r === 'locked') throw new AppError(400, 'code_locked', '错误次数过多，请重新获取验证码');
      if (r === 'invalid') throw new AppError(400, 'invalid_code', '验证码错误');
    }
    return this.elevate(sessionToken);
  }

  private async elevate(sessionToken: string): Promise<{ elevatedUntil: string }> {
    const until = new Date(Date.now() + STEP_UP_TTL_MS).toISOString();
    await this.d.db.prepare('UPDATE sessions SET elevated_until = ? WHERE token_hash = ?').run(until, sha256(sessionToken));
    return { elevatedUntil: until };
  }

  private async checkTotp(userId: string, code: string, column: 'totp_secret' | 'totp_pending_secret'): Promise<void> {
    const row = await this.d.db.prepare(`SELECT ${column} AS secret, totp_last_step FROM users WHERE id = ?`).get(userId) as
      | { secret: string | null; totp_last_step: number | null }
      | undefined;
    if (!row?.secret) throw new AppError(400, 'totp_not_setup', '尚未设置验证器');
    const step = verifyTotp(this.d.box.open(row.secret), code, { lastUsedStep: row.totp_last_step });
    if (step === undefined) throw new AppError(400, 'invalid_code', '验证码错误');
    await this.d.db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, userId);
  }

  // ---------------- TOTP enrollment ----------------

  async beginTotpSetup(user: User): Promise<{ secret: string; uri: string; qrDataUrl: string }> {
    if (user.totpEnabled) throw new AppError(409, 'totp_enabled', '已开启验证器');
    const secret = generateTotpSecret();
    await this.d.db.prepare('UPDATE users SET totp_pending_secret = ? WHERE id = ?').run(this.d.box.seal(secret), user.id);
    const uri = otpauthUri(secret, user.email, this.appName());
    const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { secret, uri, qrDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` };
  }

  async confirmTotpSetup(user: User, sessionToken: string, code: string): Promise<User> {
    this.d.limiter.hit(`stepup-verify:${user.id}`, 10, 15 * MIN);
    await this.checkTotp(user.id, code.replace(/\s/g, ''), 'totp_pending_secret');
    await this.d.db.prepare('UPDATE users SET totp_secret = totp_pending_secret, totp_pending_secret = NULL WHERE id = ?').run(user.id);
    await this.elevate(sessionToken);
    return this.d.users.get(user.id);
  }

  // ---------------- second password ----------------

  /** Set or change the second password. Caller must ensure the session is elevated. */
  async setSecurityPassword(user: User, password: string): Promise<User> {
    validateSecurityPassword(password);
    const row = await this.d.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as { password_hash: string | null } | undefined;
    if (row?.password_hash && (await verifyPassword(password, row.password_hash))) {
      throw new AppError(400, 'same_as_login_password', '二次密码不能和登录密码相同');
    }
    await this.d.db.prepare('UPDATE users SET security_password_hash = ? WHERE id = ?').run(await hashPassword(password), user.id);
    return this.d.users.get(user.id);
  }

  /** Caller must ensure the session is elevated. */
  async removeSecurityPassword(user: User): Promise<User> {
    await this.d.db.prepare('UPDATE users SET security_password_hash = NULL WHERE id = ?').run(user.id);
    return this.d.users.get(user.id);
  }

  /** Caller must ensure the session is elevated. */
  async disableTotp(user: User): Promise<User> {
    await this.d.db.prepare('UPDATE users SET totp_secret = NULL, totp_pending_secret = NULL, totp_last_step = NULL WHERE id = ?').run(user.id);
    return this.d.users.get(user.id);
  }
}
