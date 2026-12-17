// Platform-level real-name verification (KYC). The platform owns the identity and the ID document
// images, and staff review them here. An approved identity is then pushed to every upstream issuer
// (CardholderService.syncIdentity), so adding a second channel needs no new KYC from users.
// Identity JSON and images are sealed at rest (AES-256-GCM); images are only decrypted for admins and,
// for issuers that take them with the identity (Airwallex), to upload the ID document's front and back.

import { createHash, randomUUID } from 'node:crypto';
import { nowIso, type Db } from '../db/database.ts';
import { AppError, conflict, notFound } from '../errors.ts';
import type { CardholderIdentity } from '../providers/types.ts';
import type { SecretBox } from '../security/secretBox.ts';

/** REVOKED: an approval withdrawn by an admin (e.g. wrong data); the user submits again. */
export type KycStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVOKED';
export const KYC_DOC_KINDS = ['ID_FRONT', 'ID_BACK', 'SELFIE', 'PROOF_OF_ADDRESS'] as const;
export type KycDocKind = (typeof KYC_DOC_KINDS)[number];
export type KycIdType = 'PASSPORT' | 'ID_CARD' | 'DRIVERS_LICENSE';

/** What the user submits: a complete identity incl. the ID document's details. */
export type KycIdentity = CardholderIdentity & {
  nationality: string;
  identification: NonNullable<CardholderIdentity['identification']> & { type: KycIdType };
  mobileNumber?: string;
};

export interface KycDocumentInput {
  kind: KycDocKind;
  data: Buffer;
}

export interface KycDocumentMeta {
  id: string;
  kind: KycDocKind;
  mime: string;
  size: number;
  createdAt: string;
}

export interface KycSubmission {
  id: string;
  userId: string;
  status: KycStatus;
  fullName: string;
  idType: KycIdType;
  country: string;
  rejectReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What the user sees about their own verification. */
export interface KycState {
  status: 'NONE' | KycStatus;
  submittedAt: string | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  fullName: string | null;
}

interface Row {
  id: string;
  user_id: string;
  status: KycStatus;
  full_name: string;
  id_type: KycIdType;
  country: string;
  identity_sealed: string;
  reject_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

const toSubmission = (r: Row): KycSubmission => ({
  id: r.id,
  userId: r.user_id,
  status: r.status,
  fullName: r.full_name,
  idType: r.id_type,
  country: r.country,
  rejectReason: r.reject_reason,
  reviewedBy: r.reviewed_by,
  reviewedAt: r.reviewed_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const KYC_MAX_DOC_BYTES = 5 * 1024 * 1024;

/** Accept images only, identified by their bytes (the client's declared type is ignored). */
export function sniffImage(b: Buffer): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Which images an ID type needs. A selfie holding the document is always required. */
export function requiredDocs(idType: KycIdType): KycDocKind[] {
  return idType === 'PASSPORT' ? ['ID_FRONT', 'SELFIE'] : ['ID_FRONT', 'ID_BACK', 'SELFIE'];
}

export class KycService {
  private readonly db: Db;
  private readonly box: SecretBox;

  constructor(db: Db, box: SecretBox) {
    this.db = db;
    this.box = box;
  }

  async submit(userId: string, identity: KycIdentity, documents: KycDocumentInput[]): Promise<KycSubmission> {
    const latest = await this.latest(userId);
    if (latest?.status === 'PENDING') throw conflict('kyc_pending', '实名资料正在审核中，请耐心等待');
    if (latest?.status === 'APPROVED') throw conflict('already_verified', '已完成实名认证');

    const kinds = new Set<KycDocKind>();
    for (const d of documents) {
      if (kinds.has(d.kind)) throw new AppError(400, 'kyc_duplicate_document', `重复上传：${d.kind}`);
      kinds.add(d.kind);
    }
    const missing = requiredDocs(identity.identification.type).filter((k) => !kinds.has(k));
    if (missing.length) throw new AppError(400, 'kyc_documents_missing', `缺少证件照片：${missing.join(', ')}`);
    const files = documents.map((d) => {
      if (!d.data.length || d.data.length > KYC_MAX_DOC_BYTES) throw new AppError(400, 'kyc_document_size', '每张图片不能超过 5MB');
      const mime = sniffImage(d.data);
      if (!mime) throw new AppError(400, 'kyc_document_type', '证件照片仅支持 JPG、PNG、WEBP');
      return { ...d, mime };
    });

    const now = nowIso();
    const id = randomUUID();
    const fullName = [identity.name.firstName, identity.name.middleName, identity.name.lastName].filter(Boolean).join(' ');
    await this.db.exec('BEGIN');
    try {
      await this.db
        .prepare(
          `INSERT INTO kyc_submissions (id, user_id, status, full_name, id_type, country, identity_sealed, created_at, updated_at)
           VALUES (?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, userId, fullName, identity.identification.type, identity.identification.country, this.box.seal(JSON.stringify(identity)), now, now);
      const ins = this.db.prepare(
        'INSERT INTO kyc_documents (id, submission_id, kind, mime, size, sha256, data_sealed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const f of files) {
        await ins.run(randomUUID(), id, f.kind, f.mime, f.data.length, createHash('sha256').update(f.data).digest('hex'), this.box.sealBytes(f.data), now);
      }
      await this.db.exec('COMMIT');
    } catch (err) {
      await this.db.exec('ROLLBACK');
      throw err;
    }
    return this.get(id);
  }

  async get(id: string): Promise<KycSubmission> {
    const row = await this.db.prepare('SELECT * FROM kyc_submissions WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw notFound('KYC submission');
    return toSubmission(row);
  }

  async latest(userId: string): Promise<KycSubmission | null> {
    const row = await this.db.prepare('SELECT * FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC, seq DESC LIMIT 1').get(userId) as Row | undefined;
    return row ? toSubmission(row) : null;
  }

  async state(userId: string): Promise<KycState> {
    const s = await this.latest(userId);
    return {
      status: s?.status ?? 'NONE',
      submittedAt: s?.createdAt ?? null,
      reviewedAt: s?.reviewedAt ?? null,
      rejectReason: s?.status === 'REJECTED' || s?.status === 'REVOKED' ? s.rejectReason : null,
      fullName: s?.status === 'APPROVED' ? s.fullName : null,
    };
  }

  /** The approved identity to send upstream, or null when the user is not verified. */
  async approvedIdentity(userId: string): Promise<KycIdentity | null> {
    const row = await this.db
      .prepare(`SELECT identity_sealed FROM kyc_submissions WHERE user_id = ? AND status = 'APPROVED' ORDER BY reviewed_at DESC LIMIT 1`)
      .get(userId) as { identity_sealed: string } | undefined;
    return row ? (JSON.parse(this.box.open(row.identity_sealed)) as KycIdentity) : null;
  }

  /** The ID document images (front, back) of the user's approved submission, for issuers that take them. */
  async approvedDocumentImages(userId: string): Promise<{ kind: 'ID_FRONT' | 'ID_BACK'; mime: string; data: Buffer }[]> {
    const rows = await this.db
      .prepare(
        `SELECT d.kind, d.mime, d.data_sealed FROM kyc_documents d
         WHERE d.kind IN ('ID_FRONT', 'ID_BACK') AND d.submission_id = (
           SELECT id FROM kyc_submissions WHERE user_id = ? AND status = 'APPROVED' ORDER BY reviewed_at DESC LIMIT 1)
         ORDER BY d.created_at, d.seq`,
      )
      .all(userId) as unknown as { kind: 'ID_FRONT' | 'ID_BACK'; mime: string; data_sealed: Uint8Array }[];
    return rows.map((r) => ({ kind: r.kind, mime: r.mime, data: this.box.openBytes(r.data_sealed) }));
  }

  /** Full identity, for reviewers only. */
  async identity(id: string): Promise<KycIdentity> {
    const row = await this.db.prepare('SELECT identity_sealed FROM kyc_submissions WHERE id = ?').get(id) as { identity_sealed: string } | undefined;
    if (!row) throw notFound('KYC submission');
    return JSON.parse(this.box.open(row.identity_sealed)) as KycIdentity;
  }

  async documents(submissionId: string): Promise<KycDocumentMeta[]> {
    return (
      await this.db
        .prepare('SELECT id, kind, mime, size, created_at FROM kyc_documents WHERE submission_id = ? ORDER BY created_at, seq')
        .all(submissionId) as unknown as { id: string; kind: KycDocKind; mime: string; size: number; created_at: string }[]
    ).map((r) => ({ id: r.id, kind: r.kind, mime: r.mime, size: r.size, createdAt: r.created_at }));
  }

  async document(submissionId: string, docId: string): Promise<{ mime: string; data: Buffer; kind: KycDocKind }> {
    const row = await this.db
      .prepare('SELECT kind, mime, data_sealed FROM kyc_documents WHERE id = ? AND submission_id = ?')
      .get(docId, submissionId) as { kind: KycDocKind; mime: string; data_sealed: Uint8Array } | undefined;
    if (!row) throw notFound('KYC document');
    return { kind: row.kind, mime: row.mime, data: this.box.openBytes(row.data_sealed) };
  }

  async list(opts: { status?: string; q?: string; limit: number; offset: number }): Promise<{ items: (KycSubmission & { userEmail: string })[]; total: number }> {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.status) { where.push('k.status = ?'); args.push(opts.status); }
    if (opts.q) { where.push('(u.email ILIKE ? OR k.full_name ILIKE ?)'); args.push(`%${opts.q}%`, `%${opts.q}%`); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((await this.db.prepare(`SELECT COUNT(*) AS n FROM kyc_submissions k JOIN users u ON u.id = k.user_id ${w}`).get(...args) as { n: number }).n);
    const rows = await this.db
      .prepare(`SELECT k.*, u.email AS user_email FROM kyc_submissions k JOIN users u ON u.id = k.user_id ${w} ORDER BY k.created_at DESC LIMIT ? OFFSET ?`)
      .all(...args, opts.limit, opts.offset) as unknown as (Row & { user_email: string })[];
    return { items: rows.map((r) => ({ ...toSubmission(r), userEmail: r.user_email })), total };
  }

  async listByUser(userId: string): Promise<KycSubmission[]> {
    return (await this.db.prepare('SELECT * FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC').all(userId) as unknown as Row[]).map(toSubmission);
  }

  async countPending(): Promise<number> {
    return Number((await this.db.prepare(`SELECT COUNT(*) AS n FROM kyc_submissions WHERE status = 'PENDING'`).get() as { n: number }).n);
  }

  approve(id: string, adminId: string): Promise<KycSubmission> {
    return this.review(id, adminId, 'APPROVED', null);
  }

  reject(id: string, adminId: string, reason: string): Promise<KycSubmission> {
    return this.review(id, adminId, 'REJECTED', reason);
  }

  /** Withdraw an approval so the user can submit corrected data; the reason is shown to them. */
  async revoke(id: string, adminId: string, reason: string): Promise<KycSubmission> {
    const now = nowIso();
    const res = await this.db
      .prepare(`UPDATE kyc_submissions SET status = 'REVOKED', reject_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'APPROVED'`)
      .run(reason, adminId, now, now, id);
    if (Number(res.changes) === 0) {
      await this.get(id);
      throw conflict('kyc_not_approved', '只能撤销已通过的实名');
    }
    return this.get(id);
  }

  private async review(id: string, adminId: string, status: KycStatus, reason: string | null): Promise<KycSubmission> {
    const now = nowIso();
    const res = await this.db
      .prepare(`UPDATE kyc_submissions SET status = ?, reject_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`)
      .run(status, reason, adminId, now, now, id);
    if (Number(res.changes) === 0) {
      await this.get(id); // 404 when missing
      throw conflict('kyc_not_pending', '该申请已审核过');
    }
    return this.get(id);
  }
}
