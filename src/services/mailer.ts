// Outbound email. Every message is recorded in email_outbox (admin can audit delivery).
// - SMTP comes from admin settings (settings.smtp, enabled) and falls back to the SMTP_URL env var.
// - With SMTP configured: sent via nodemailer; the body is NOT stored (it may contain secrets).
// - Without SMTP (local dev): nothing leaves the machine; the body is stored so the dev UI can show it.

import { randomUUID } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { nowIso, type Db } from '../db/database.ts';
import type { SettingsService } from './settings.ts';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  purpose: string;
  userId?: string;
}

export interface OutboxEntry {
  id: string;
  userId: string | null;
  to: string;
  purpose: string;
  subject: string;
  bodyText: string | null;
  status: 'LOGGED' | 'SENT' | 'FAILED';
  error: string | null;
  createdAt: string;
}

interface Row {
  id: string;
  user_id: string | null;
  to_email: string;
  purpose: string;
  subject: string;
  body_text: string | null;
  status: OutboxEntry['status'];
  error: string | null;
  created_at: string;
}

const toEntry = (r: Row): OutboxEntry => ({
  id: r.id, userId: r.user_id, to: r.to_email, purpose: r.purpose, subject: r.subject,
  bodyText: r.body_text, status: r.status, error: r.error, createdAt: r.created_at,
});

export interface MailerOptions {
  smtpUrl?: string;
  from: string;
  settings?: SettingsService;
  logger?: { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
}

export class Mailer {
  private readonly db: Db;
  private readonly envTransport: Transporter | undefined;
  private readonly from: string;
  private readonly settings: SettingsService | undefined;
  private readonly log: NonNullable<MailerOptions['logger']>;
  private dbTransport: { version: string; transport: Transporter; from: string } | undefined;

  constructor(db: Db, opts: MailerOptions) {
    this.db = db;
    this.from = opts.from;
    this.settings = opts.settings;
    this.envTransport = opts.smtpUrl ? nodemailer.createTransport(opts.smtpUrl) : undefined;
    this.log = opts.logger ?? { info: () => {}, error: () => {} };
  }

  /** Where mail goes right now: admin-configured SMTP, the SMTP_URL env var, or nowhere (outbox only). */
  get source(): 'settings' | 'env' | 'none' {
    if (this.settingsTransport()) return 'settings';
    return this.envTransport ? 'env' : 'none';
  }

  get delivers(): boolean {
    return this.source !== 'none';
  }

  private settingsTransport(): { transport: Transporter; from: string } | undefined {
    const smtp = this.settings?.get('smtp');
    if (!smtp?.enabled || !smtp.host) return undefined;
    const version = this.settings!.updatedAt('smtp') ?? '';
    if (this.dbTransport?.version !== version) {
      this.dbTransport?.transport.close();
      const pass = this.settings!.secret('smtp', 'password');
      const transport = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: smtp.user ? { user: smtp.user, pass: pass ?? '' } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
      this.dbTransport = { version, transport, from: smtp.from || this.from };
    }
    return this.dbTransport;
  }

  private current(): { transport: Transporter; from: string } | undefined {
    return this.settingsTransport() ?? (this.envTransport ? { transport: this.envTransport, from: this.from } : undefined);
  }

  /** Admin "send test email": unlike send(), reports the SMTP error to the caller. */
  async sendTest(to: string, appName: string): Promise<void> {
    const t = await this.current();
    if (!t) throw new Error('未配置 SMTP');
    const subject = `${appName} SMTP 测试邮件`;
    const id = randomUUID();
    try {
      await t.transport.sendMail({ from: t.from, to, subject, text: `这是一封测试邮件，收到即表示 SMTP 配置可用。

${nowIso()}` });
      await this.record(id, { to, subject, purpose: 'smtp_test' }, 'SENT', null, null);
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err).slice(0, 500);
      await this.record(id, { to, subject, purpose: 'smtp_test' }, 'FAILED', message, null);
      throw new Error(message);
    }
  }

  private async record(id: string, msg: Pick<MailMessage, 'to' | 'subject' | 'purpose' | 'userId'>, status: OutboxEntry['status'], error: string | null, body: string | null) {
    await this.db
      .prepare('INSERT INTO email_outbox (id, user_id, to_email, purpose, subject, body_text, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, msg.userId ?? null, msg.to, msg.purpose, msg.subject, body, status, error, nowIso());
  }

  /**
   * Never throws: a failed delivery is recorded and logged; callers must not leak whether it worked.
   * Resolves to the outbox status (LOGGED = no SMTP, kept in the outbox only).
   */
  async send(msg: MailMessage): Promise<OutboxEntry['status']> {
    const id = randomUUID();
    const insert = (status: OutboxEntry['status'], error: string | null, body: string | null) => this.record(id, msg, status, error, body);
    const t = await this.current();
    if (!t) {
      await insert('LOGGED', null, msg.text);
      this.log.info({ to: msg.to, purpose: msg.purpose }, 'email logged to outbox (no SMTP configured)');
      return 'LOGGED';
    }
    try {
      await t.transport.sendMail({ from: t.from, to: msg.to, subject: msg.subject, text: msg.text });
      await insert('SENT', null, null);
      return 'SENT';
    } catch (err) {
      await insert('FAILED', String(err instanceof Error ? err.message : err).slice(0, 500), null);
      this.log.error({ err, to: msg.to, purpose: msg.purpose }, 'email delivery failed');
      return 'FAILED';
    }
  }

  async list(opts: { to?: string; limit?: number } = {}): Promise<OutboxEntry[]> {
    const limit = Math.min(opts.limit ?? 50, 200);
    const rows = opts.to
      ? await this.db.prepare('SELECT * FROM email_outbox WHERE to_email = ? ORDER BY created_at DESC, seq DESC LIMIT ?').all(opts.to, limit)
      : await this.db.prepare('SELECT * FROM email_outbox ORDER BY created_at DESC, seq DESC LIMIT ?').all(limit);
    return (rows as unknown as Row[]).map(toEntry);
  }
}
