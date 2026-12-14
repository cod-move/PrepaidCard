// Admin-only operations and the audit trail. Every admin write goes through `audit()`.

import { randomUUID } from 'node:crypto';
import { nowIso, transaction, type Db } from '../db/database.ts';
import { AppError } from '../errors.ts';
import type { WalletService } from './wallet.ts';

export interface AuditEntry {
  id: string;
  adminId: string;
  adminEmail: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: unknown;
  ip: string | null;
  createdAt: string;
}

export class AdminService {
  private readonly db: Db;
  private readonly wallet: WalletService;

  constructor(db: Db, wallet: WalletService) {
    this.db = db;
    this.wallet = wallet;
  }

  async audit(adminId: string, action: string, target: { type?: string; id?: string } = {}, detail: unknown = null, ip: string | null = null): Promise<void> {
    await this.db
      .prepare('INSERT INTO admin_audit (id, admin_id, action, target_type, target_id, detail_json, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), adminId, action, target.type ?? null, target.id ?? null, detail === null ? null : JSON.stringify(detail), ip, nowIso());
  }

  async auditLog(limit = 100, offset = 0): Promise<{ items: AuditEntry[]; total: number }> {
    const total = Number((await this.db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get() as { n: number }).n);
    const rows = await this.db
      .prepare(
        `SELECT a.*, u.email AS admin_email FROM admin_audit a LEFT JOIN users u ON u.id = a.admin_id
         ORDER BY a.created_at DESC, a.seq DESC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as Array<Record<string, string | null>>;
    return {
      total,
      items: rows.map((r) => ({
        id: String(r.id), adminId: String(r.admin_id), adminEmail: r.admin_email ?? null, action: String(r.action),
        targetType: r.target_type ?? null, targetId: r.target_id ?? null, detail: r.detail_json ? JSON.parse(r.detail_json) : null,
        ip: r.ip ?? null, createdAt: String(r.created_at),
      })),
    };
  }

  /** Manual balance correction (positive = credit, negative = debit; never overdraws). */
  adjustBalance(adminId: string, userId: string, currency: string, amount: number, reason: string, ip: string | null) {
    if (!Number.isSafeInteger(amount) || amount === 0) throw new AppError(400, 'invalid_amount', '调整金额必须为非零整数');
    const cur = currency.toUpperCase();
    return transaction(this.db, async () => {
      await this.wallet.apply({ userId, currency: cur, type: 'ADJUSTMENT', availableDelta: amount, reference: `adj:${randomUUID()}`, note: reason });
      await this.audit(adminId, 'wallet.adjust', { type: 'user', id: userId }, { currency: cur, amount, reason }, ip);
      return this.wallet.balance(userId, cur);
    });
  }
}
