// Admin console API (/admin/api/*). Same session cookie as the web app; the account must have role=admin.
// Money and pricing changes additionally need a fresh second factor (step-up), and every write is audited.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../app.ts';
import { AppError } from '../errors.ts';
import type { User } from '../services/users.ts';
import { isElevated, sessionHook, stepUpRequired } from './appRoutes.ts';
import { currency } from './routes.ts';
import { amountRangeSchema, bepusdtSchema, epaySchema, EPAY_TYPES, cardLimitSchema, currencySettingsSchema, PLATFORM_CURRENCIES, smtpSchema } from '../services/settings.ts';
import { CHANNEL_TYPES } from '../services/channels.ts';
import { CARD_TYPES, FEE_KINDS, type CardProduct } from '../services/fees.ts';
import { DISCOUNT_TYPES, type Coupon } from '../services/coupons.ts';

const idParam = z.object({ id: z.uuid() });
const page = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.string().max(20).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const feeKind = z.enum(FEE_KINDS);
const ruleBody = z.object({
  kind: feeKind,
  productId: z.uuid().nullish(),
  currency: currency.nullish(),
  userId: z.uuid().nullish(),
  fixedAmount: z.number().int().min(0).max(100_000_000).default(0),
  rateBps: z.number().int().min(0).max(10_000).default(0),
});
const productBody = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).nullish(),
  bin: z.string().trim().regex(/^([0-9]{6}([0-9]{2})?)?$/, 'BIN 必须是 6 位或 8 位数字').nullish(),
  /** Issuing channel; omitted on update = unchanged, null = the default channel. */
  provider: z.string().max(40).nullish(),
  enabled: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(9999).default(0),
  /** Regular cards, single-use cards, or both; omitted on update = unchanged. */
  cardTypes: z.enum(CARD_TYPES).optional(),
  /** Only users with approved real-name verification may open it; omitted on update = unchanged. */
  requireKyc: z.boolean().optional(),
  /** Product's own amount ranges (minor units); a missing kind uses the platform default. Omitted = unchanged. */
  limits: z.object({ regular: amountRangeSchema.optional(), singleUse: amountRangeSchema.optional() }).optional(),
  /** Product's own fees; omit a field to leave it, null to fall back to the platform default. */
  fees: z
    .object({
      issueFee: z.object({ currency, amount: z.number().int().min(0).max(100_000_000) }).nullish(),
      /** Single-use cards' issue fee; null = same as the regular resolution (single-use default, else issue fee). */
      singleUseIssueFee: z.object({ currency, amount: z.number().int().min(0).max(100_000_000) }).nullish(),
      fxRateBps: z.number().int().min(0).max(10_000).nullish(),
    })
    .optional(),
});
const channelParam = z.object({ name: z.string().max(40) });
const channelBody = z.object({
  displayName: z.string().trim().min(1, '请填写名称').max(40),
  sortOrder: z.number().int().min(0).max(9999).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  /** Allow single-use cards on this channel (only if the adapter supports them). */
  singleUse: z.boolean().optional(),
});
const reason = z.string().trim().min(2, '请填写原因').max(200);

/** Codes in mail subjects (e.g. step-up OTPs) are never shown to admins. */
const redactSubject = (s: string) => s.replace(/[0-9]{6}/g, '••••••');

export function registerAdminRoutes(app: FastifyInstance, s: Services): void {
  app.addHook('onRequest', sessionHook(s, () => false));
  app.addHook('preHandler', async (req, reply) => {
    if (req.user?.role !== 'admin') return reply.status(403).send({ error: { code: 'forbidden', message: '需要管理员权限' } });
  });

  const admin = (req: FastifyRequest): User => req.user!;
  const elevated = (req: FastifyRequest) => {
    if (!isElevated(req)) throw stepUpRequired();
  };
  const audit = (req: FastifyRequest, action: string, target: { type?: string; id?: string }, detail: unknown = null) =>
    s.admin.audit(admin(req).id, action, target, detail, req.ip);

  app.get('/overview', async () => {
    const users = (await s.users.search(undefined, 1, 0)).total;
    return {
      users,
      cards: await s.cards.countByStatus(),
      wallets: await s.wallet.totals(),
      feeRevenue: await s.wallet.feeRevenue(),
      commissionPaid: await s.wallet.commissionTotals(),
      reviewCount: (await s.transactions.list({ review: true, limit: 1 })).total,
      kycPending: await s.kyc.countPending(),
    };
  });

  // ---------- users ----------
  app.get('/users', async (req) => {
    const q = page.parse(req.query);
    return s.users.search(q.q, q.limit, q.offset);
  });
  app.get('/users/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    return {
      user: await s.users.get(id),
      cardholders: await s.cardholders.listByUser(id),
      kyc: await s.kyc.listByUser(id),
      balances: await s.wallet.balances(id),
      cards: await s.cards.listByUser(id),
      ledger: await s.wallet.entries(id, 50),
      feeRules: await s.fees.listRules({ userId: id }),
      referral: await s.referrals.info(id),
      referrals: await s.referrals.referralsOf(id, 100),
      commissions: await s.referrals.commissionsOf(id, 50),
    };
  });
  // Referral settings of a user: their commission rate as a referrer, and their own referrer.
  app.post('/users/:id/referral', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const body = z.object({
      commissionBps: z.number().int().min(0).max(10_000).nullable().optional(),
      referrerEmail: z.string().trim().max(200).nullable().optional(),
    }).parse(req.body);
    const before = await s.referrals.info(id);
    if (body.commissionBps !== undefined) await s.referrals.setCommissionRate(id, body.commissionBps);
    if (body.referrerEmail !== undefined) {
      const referrer = body.referrerEmail ? await s.users.findByEmail(body.referrerEmail) : null;
      if (body.referrerEmail && !referrer) throw new AppError(404, 'referrer_not_found', `找不到用户 ${body.referrerEmail}`);
      await s.referrals.setReferrer(id, referrer?.id ?? null);
    }
    const after = await s.referrals.info(id);
    await audit(req, 'user.referral', { type: 'user', id }, {
      before: { commissionBps: before.commissionBps, referrer: before.referrer?.email ?? null },
      after: { commissionBps: after.commissionBps, referrer: after.referrer?.email ?? null },
    });
    return after;
  });
  app.post('/users/:id/adjust', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    await s.users.get(id);
    const body = z.object({ currency, amount: z.number().int().min(-100_000_000).max(100_000_000), reason }).parse(req.body);
    return s.admin.adjustBalance(admin(req).id, id, body.currency, body.amount, body.reason, req.ip);
  });
  app.post('/users/:id/max-cards', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const limit = z.number().int().min(0).max(1000).nullable().optional();
    const body = z.object({ maxCards: limit, maxSingleUseCards: limit }).parse(req.body);
    const user = await s.users.setMaxCards(id, { regular: body.maxCards, singleUse: body.maxSingleUseCards });
    await audit(req, 'user.max_cards', { type: 'user', id }, body);
    return user;
  });
  app.post('/users/:id/disable', async (req) => {
    const { id } = idParam.parse(req.params);
    if (id === admin(req).id) throw new AppError(400, 'cannot_disable_self', '不能停用自己的账户');
    const body = z.object({ reason }).parse(req.body);
    const user = await s.users.setDisabled(id, true);
    await audit(req, 'user.disable', { type: 'user', id }, body);
    return user;
  });
  app.post('/users/:id/enable', async (req) => {
    const { id } = idParam.parse(req.params);
    const user = await s.users.setDisabled(id, false);
    await audit(req, 'user.enable', { type: 'user', id });
    return user;
  });

  // ---------- real-name verification (platform KYC) ----------
  app.get('/kyc', async (req) => {
    const q = page.parse(req.query);
    return s.kyc.list({ status: q.status, q: q.q, limit: q.limit, offset: q.offset });
  });
  app.get('/kyc/:id', async (req) => {
    const { id } = idParam.parse(req.params);
    const sub = await s.kyc.get(id);
    // Reading someone's identity is itself audited.
    await audit(req, 'kyc.view', { type: 'kyc', id });
    return {
      submission: sub,
      identity: await s.kyc.identity(id),
      documents: await s.kyc.documents(id),
      user: await s.users.get(sub.userId),
      cardholders: await s.cardholders.listByUser(sub.userId),
      history: (await s.kyc.listByUser(sub.userId)).filter((h) => h.id !== id),
    };
  });
  app.get('/kyc/:id/documents/:docId', async (req, reply) => {
    const { id, docId } = z.object({ id: z.uuid(), docId: z.uuid() }).parse(req.params);
    const doc = await s.kyc.document(id, docId);
    await audit(req, 'kyc.view_document', { type: 'kyc', id }, { document: docId, kind: doc.kind });
    return reply
      .header('Content-Type', doc.mime)
      .header('Cache-Control', 'no-store')
      .header('Content-Disposition', 'inline')
      .header('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox")
      .send(doc.data);
  });
  app.post('/kyc/:id/approve', async (req) => {
    const { id } = idParam.parse(req.params);
    const sub = await s.kyc.approve(id, admin(req).id);
    await audit(req, 'kyc.approve', { type: 'kyc', id }, { userId: sub.userId });
    // Start the issuer's own check now (default channel) and push to every other channel;
    // per-channel failures are recorded and can be retried.
    const sync = await s.cardholders.startVerification(sub.userId, (await s.users.get(sub.userId)).email);
    return { submission: sub, sync };
  });
  app.post('/kyc/:id/reject', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ reason }).parse(req.body);
    const sub = await s.kyc.reject(id, admin(req).id, body.reason);
    await audit(req, 'kyc.reject', { type: 'kyc', id }, { userId: sub.userId, reason: body.reason });
    return { submission: sub };
  });
  app.post('/kyc/:id/revoke', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const body = z.object({ reason }).parse(req.body);
    const sub = await s.kyc.revoke(id, admin(req).id, body.reason);
    await s.cardholders.resetUpgrade(sub.userId);
    await audit(req, 'kyc.revoke', { type: 'kyc', id }, { userId: sub.userId, reason: body.reason });
    return { submission: sub };
  });
  app.post('/cardholders/:id/refresh', async (req) => {
    const { id } = idParam.parse(req.params);
    return { cardholder: await s.cardholders.refresh(id) };
  });
  // Re-send an approved identity: create the cardholder on the default channel if missing, upgrade DELEGATEs,
  // and retry INDIVIDUAL cardholders that are INCOMPLETE or failed to sync.
  app.post('/users/:id/kyc-sync', async (req) => {
    const { id } = idParam.parse(req.params);
    const user = await s.users.get(id);
    if ((await s.kyc.state(id)).status !== 'APPROVED') throw new AppError(409, 'kyc_not_approved', '该用户的实名还未通过，不能提交到渠道');
    const sync = await s.cardholders.startVerification(id, user.email, { resend: true });
    await audit(req, 'kyc.sync', { type: 'user', id }, { results: sync.map((r) => ({ provider: r.cardholder?.provider ?? null, error: r.error ?? null })) });
    return { sync };
  });

  // Import a card opened at the issuer directly (e.g. by hand in Airwallex) into the user's account as a
  // PREFUNDED card. preview: only check it and show the amounts; the import moves wallet money (elevated).
  app.post('/users/:id/cards/import', async (req) => {
    const { id } = idParam.parse(req.params);
    await s.users.get(id);
    const body = z.object({
      channel: z.string().trim().min(1).max(100),
      providerCardId: z.string().trim().min(1).max(200),
      nickname: z.string().trim().max(60).optional(),
      preview: z.boolean().optional(),
    }).parse(req.body);
    if (body.preview) return { preview: await s.cards.previewImport(id, body.channel, body.providerCardId) };
    elevated(req);
    const r = await s.cards.importCard(id, body.channel, body.providerCardId, { nickname: body.nickname });
    await audit(req, 'card.import', { type: 'card', id: r.card.id }, {
      userId: id, channel: body.channel, providerCardId: r.preview.providerCardId, currency: r.preview.currency,
      limit: r.preview.limit, fromWallet: r.preview.remaining, spentBefore: r.preview.spentBefore, newCardholder: r.preview.newCardholder,
    });
    return r;
  });

  // ---------- cards ----------
  app.get('/cards', async (req) => {
    const q = page.parse(req.query);
    return s.cards.list({ status: q.status, q: q.q, limit: q.limit, offset: q.offset });
  });
  for (const action of ['freeze', 'unfreeze', 'close'] as const) {
    app.post(`/cards/:id/${action}`, async (req) => {
      const { id } = idParam.parse(req.params);
      const card = await s.cards[action](id);
      await audit(req, `card.${action}`, { type: 'card', id });
      return card;
    });
  }
  // Delete a card that failed to issue (no upstream card, fee and reserve already returned).
  app.post('/cards/:id/delete', async (req) => {
    const { id } = idParam.parse(req.params);
    const card = await s.cards.remove(id);
    await audit(req, 'card.delete', { type: 'card', id }, {
      userId: card.userId, provider: card.provider, currency: card.currency, amount: card.allocatedAmount,
      issueFee: card.issueFee, failureReason: card.failureReason, createdAt: card.createdAt,
    });
    return { ok: true };
  });
  app.get('/cards/:id/limits', async (req) => s.cards.remainingLimits(idParam.parse(req.params).id));
  // Change a card's limits. PREFUNDED: the total is the money on the card, moved from / to the wallet.
  app.post('/cards/:id/limits', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const amount = z.number().int().min(1).max(100_000_000);
    const body = z.object({ amount: amount.nullable().optional(), perTransactionLimit: amount.nullable().optional(), reason }).parse(req.body);
    const before = await s.cards.get(id);
    const card = await s.cards.adjustLimits(id, { amount: body.amount, perTransactionLimit: body.perTransactionLimit });
    await audit(req, 'card.limits', { type: 'card', id }, {
      reason: body.reason, currency: card.currency,
      before: { allocated: before.allocatedAmount, limits: before.controls.limits },
      after: { allocated: card.allocatedAmount, limits: card.controls.limits },
    });
    return card;
  });

  // ---------- transactions ----------
  app.get('/transactions', async (req) => {
    const q = page.extend({ review: z.enum(['1', '0']).optional(), userId: z.uuid().optional() }).parse(req.query);
    return s.transactions.list({ review: q.review === '1', userId: q.userId, limit: q.limit, offset: q.offset });
  });
  app.post('/transactions/:id/resolve', async (req) => {
    const { id } = idParam.parse(req.params);
    const { note } = z.object({ note: reason }).parse(req.body);
    const tx = await s.transactions.resolveReview(id, admin(req).id, note);
    await audit(req, 'transaction.resolve', { type: 'transaction', id }, { note });
    return tx;
  });

  // ---------- issuing channels ----------
  app.get('/channels', async () => ({ items: await s.channels.list(), defaultChannel: s.providers.defaultNameOf(), creatableTypes: s.channels.creatableTypes() }));
  app.post('/channels', async (req, reply) => {
    elevated(req);
    const body = channelBody.extend({ name: z.string(), type: z.enum(CHANNEL_TYPES) }).parse(req.body);
    let ch = await s.channels.create({ name: body.name, type: body.type, displayName: body.displayName, config: body.config ?? {} });
    if (body.singleUse === false) ch = await s.channels.update(ch.name, { singleUse: false });
    await audit(req, 'channel.create', { type: 'channel', id: ch.name }, { type: ch.type, displayName: ch.displayName, config: ch.config });
    return reply.status(201).send(ch);
  });
  app.post('/channels/:name', async (req) => {
    elevated(req);
    const { name } = channelParam.parse(req.params);
    const body = channelBody.partial().parse(req.body);
    const ch = await s.channels.update(name, body);
    // Secrets never reach the audit log: only which ones were changed.
    const changed = Object.entries(body.config ?? {}).filter(([k, v]) => /secret|key/i.test(k) && v).map(([k]) => k);
    await audit(req, 'channel.update', { type: 'channel', id: name }, { displayName: body.displayName, sortOrder: body.sortOrder, singleUse: body.singleUse, config: ch.config, secretsChanged: changed });
    return ch;
  });
  app.post('/channels/:name/enable', async (req) => {
    elevated(req);
    const { name } = channelParam.parse(req.params);
    await audit(req, 'channel.enable', { type: 'channel', id: name });
    return s.channels.setEnabled(name, true);
  });
  app.post('/channels/:name/disable', async (req) => {
    elevated(req);
    const { name } = channelParam.parse(req.params);
    const body = z.object({ reason }).parse(req.body);
    const ch = await s.channels.setEnabled(name, false);
    await audit(req, 'channel.disable', { type: 'channel', id: name }, body);
    return ch;
  });
  app.post('/channels/:name/default', async (req) => {
    elevated(req);
    const { name } = channelParam.parse(req.params);
    const ch = await s.channels.setDefault(name);
    await audit(req, 'channel.default', { type: 'channel', id: name });
    return ch;
  });
  app.post('/channels/:name/delete', async (req) => {
    elevated(req);
    const { name } = channelParam.parse(req.params);
    await s.channels.remove(name);
    await audit(req, 'channel.delete', { type: 'channel', id: name });
    return { ok: true };
  });
  app.post('/channels/:name/test', async (req) => {
    const { name } = channelParam.parse(req.params);
    try {
      return await s.channels.test(name);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ---------- card products & fees ----------
  const productView = async (p: CardProduct) => ({
    ...p,
    channel: s.cards.channelOf(p),
    fees: await s.fees.productFees(p.id),
    /** The product's channel issues single-use cards right now. */
    singleUseAvailable: s.providers.singleUse(s.cards.channelOf(p)),
    /** Ranges in effect (own or platform default). */
    ranges: { regular: s.cards.amountRange(p, 'regular'), singleUse: s.cards.amountRange(p, 'singleUse') },
  });
  const saveProduct = async (req: FastifyRequest, id?: string) => {
    const { fees, ...body } = productBody.parse(req.body);
    if (body.provider && !s.providers.has(body.provider)) throw new AppError(400, 'unknown_channel', `渠道 ${body.provider} 不存在`);
    // Cards already issued stay on their channel; moving a product only affects new cards.
    if (id && body.provider === undefined) body.provider = (await s.fees.getProduct(id)).provider;
    if (!id && !body.provider) throw new AppError(400, 'channel_required', '请选择发卡渠道');
    const types = body.cardTypes ?? (id ? (await s.fees.getProduct(id)).cardTypes : 'ALL');
    if (types === 'SINGLE_USE' && !s.providers.singleUse(body.provider ?? s.providers.defaultNameOf())) {
      throw new AppError(400, 'single_use_unavailable', '所选渠道不支持（或未开启）一次性卡');
    }
    const p = await s.fees.saveProduct({ ...(id ? { id } : {}), ...body });
    if (fees) await s.fees.setProductFees(p.id, fees);
    return productView(p);
  };
  // ---------- coupons ----------
  const couponView = async (c: Coupon) => ({
    ...c,
    referrerEmail: c.referrerId ? (await s.db.prepare('SELECT email FROM users WHERE id = ?').get(c.referrerId) as { email: string } | undefined)?.email ?? null : null,
    productName: c.productId ? ((await s.fees.listProducts()).find((p) => p.id === c.productId)?.name ?? null) : null,
  });
  const couponBody = z.object({
    code: z.string().trim().min(1, '请填写券码').max(32),
    name: z.string().trim().min(1, '请填写名称').max(60),
    discountType: z.enum(DISCOUNT_TYPES),
    amount: z.number().int().min(0).max(100_000_000).optional(),
    percentBps: z.number().int().min(0).max(10_000).optional(),
    currency: currency.nullable().optional(),
    productId: z.uuid().nullable().optional(),
    maxUses: z.number().int().min(0).max(10_000_000).optional(),
    perUserLimit: z.number().int().min(0).max(1000).optional(),
    startsAt: z.iso.datetime().nullable().optional(),
    expiresAt: z.iso.datetime().nullable().optional(),
    enabled: z.boolean().optional(),
    referrerEmail: z.string().trim().max(200).nullable().optional(),
    note: z.string().trim().max(200).nullable().optional(),
  });
  const saveCoupon = async (req: FastifyRequest, id?: string) => {
    const { referrerEmail, ...body } = couponBody.parse(req.body);
    let referrerId: string | null | undefined;
    if (referrerEmail !== undefined) {
      const u = referrerEmail ? await s.users.findByEmail(referrerEmail) : null;
      if (referrerEmail && !u) throw new AppError(404, 'referrer_not_found', `找不到分佣者 ${referrerEmail}`);
      referrerId = u?.id ?? null;
    }
    if (body.productId) await s.fees.getProduct(body.productId);
    return s.coupons.save({ ...body, ...(referrerId !== undefined ? { referrerId } : {}) }, id);
  };
  app.get('/coupons', async () => ({ items: await Promise.all((await s.coupons.list()).map(couponView)) }));
  app.get('/coupons/:id/redemptions', async (req) => ({ items: await s.coupons.redemptions(idParam.parse(req.params).id) }));
  app.post('/coupons', async (req, reply) => {
    elevated(req);
    const c = await saveCoupon(req);
    await audit(req, 'coupon.create', { type: 'coupon', id: c.id }, { code: c.code, discountType: c.discountType, referrerId: c.referrerId });
    return reply.status(201).send(await couponView(c));
  });
  app.post('/coupons/:id', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const c = await saveCoupon(req, id);
    await audit(req, 'coupon.update', { type: 'coupon', id }, { code: c.code, discountType: c.discountType, referrerId: c.referrerId, enabled: c.enabled });
    return couponView(c);
  });
  for (const [action, on] of [['enable', true], ['disable', false]] as const) {
    app.post(`/coupons/:id/${action}`, async (req) => {
      const { id } = idParam.parse(req.params);
      const c = await s.coupons.setEnabled(id, on);
      await audit(req, `coupon.${action}`, { type: 'coupon', id }, { code: c.code });
      return couponView(c);
    });
  }

  app.get('/products', async () => ({ items: await Promise.all((await s.fees.listProducts()).map(productView)) }));
  app.post('/products', async (req, reply) => {
    elevated(req);
    const p = await saveProduct(req);
    await audit(req, 'product.create', { type: 'product', id: p.id }, p);
    return reply.status(201).send(p);
  });
  app.post('/products/:id', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const p = await saveProduct(req, id);
    await audit(req, 'product.update', { type: 'product', id }, p);
    return p;
  });

  app.get('/fee-rules', async (req) => {
    const q = z.object({ kind: feeKind.optional(), userId: z.uuid().optional(), scope: z.enum(['global', 'user', 'all']).default('all') }).parse(req.query);
    return { items: (await s.fees.listRules({ kind: q.kind, userId: q.userId ?? (q.scope === 'global' ? null : undefined) })).filter((r) => q.scope !== 'user' || r.userId) };
  });
  app.post('/fee-rules', async (req) => {
    elevated(req);
    const body = ruleBody.parse(req.body);
    if (body.userId) await s.users.get(body.userId);
    const rule = await s.fees.upsertRule(body);
    await audit(req, 'fee_rule.upsert', { type: 'fee_rule', id: rule.id }, rule);
    return rule;
  });
  app.post('/fee-rules/:id/delete', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const rule = await s.fees.deleteRule(id);
    await audit(req, 'fee_rule.delete', { type: 'fee_rule', id }, rule);
    return { ok: true };
  });

  // ---------- deposit orders ----------
  app.get('/deposits', async (req) => {
    const q = page.parse(req.query);
    return s.deposits.list({ status: q.status, q: q.q, limit: q.limit, offset: q.offset });
  });
  app.post('/deposits/:id/mark-paid', async (req) => {
    elevated(req);
    const { id } = idParam.parse(req.params);
    const body = z.object({ txId: z.string().trim().max(200).optional(), reason }).parse(req.body);
    const before = await s.deposits.get(id);
    if (before.status === 'PAID') throw new AppError(409, 'already_paid', '订单已到账');
    const result = await s.deposits.markPaid(id, { txId: body.txId || null, paidBy: admin(req).id });
    await audit(req, 'deposit.mark_paid', { type: 'deposit', id }, { ...body, amount: before.amount, currency: before.currency, previousStatus: before.status });
    return result;
  });

  // ---------- system settings ----------
  const settingsView = async () => ({
    branding: s.branding.view(),
    smtp: { ...s.settings.view('smtp'), activeSource: s.mailer.source },
    cards: s.settings.view('cards'),
    bepusdt: { ...s.settings.view('bepusdt'), notifyUrl: s.deposits.notifyUrl('bepusdt') },
    epay: { ...s.settings.view('epay'), notifyUrl: s.deposits.notifyUrl('epay'), returnUrl: s.deposits.returnUrl('epay', '<订单号>'), typeChoices: EPAY_TYPES },
    deposits: s.deposits.options(),
    currencies: { card: (s.settings.get('currencies')).card, ...s.deposits.currencySupport(), choices: PLATFORM_CURRENCIES, updatedAt: s.settings.updatedAt('currencies') },
  });
  app.get('/settings', async () => settingsView());
  // Secret fields: omit to keep, '' to clear. They never appear in responses or the audit log.
  const strip = (o: Record<string, unknown>, f: string) => {
    const { [f]: secret, ...rest } = o;
    return { ...rest, ...(secret !== undefined ? { [`${f}Changed`]: true } : {}) };
  };
  app.post('/settings/smtp', async (req) => {
    elevated(req);
    const body = smtpSchema.extend({ password: z.string().max(500).optional() }).parse(req.body);
    if (body.enabled && !body.host) throw new AppError(400, 'smtp_host_required', '启用 SMTP 需要填写服务器地址');
    await s.settings.set('smtp', body, admin(req).id);
    await audit(req, 'settings.smtp', { type: 'settings', id: 'smtp' }, strip(body, 'password'));
    return settingsView();
  });
  app.post('/settings/smtp/test', async (req) => {
    elevated(req);
    const { to } = z.object({ to: z.email('请输入有效的邮箱') }).parse(req.body);
    try {
      await s.mailer.sendTest(to, s.branding.name());
    } catch (err) {
      throw new AppError(424, 'smtp_failed', `发送失败：${err instanceof Error ? err.message : String(err)}`);
    }
    await audit(req, 'settings.smtp_test', { type: 'settings', id: 'smtp' }, { to });
    return { ok: true };
  });
  // Site name and icon. icon: base64 file to replace, null to remove, omitted to keep.
  app.post('/settings/branding', { bodyLimit: 512 * 1024 }, async (req) => {
    elevated(req);
    const body = z.object({
      siteName: z.string().trim().max(40, '站点名称最多 40 个字'),
      icon: z.string().max(400_000, '图标文件太大').regex(/^[A-Za-z0-9+/]*={0,2}$/, '图标数据无效').nullable().optional(),
    }).parse(req.body);
    const changed = await s.branding.save(body, admin(req).id);
    await audit(req, 'settings.branding', { type: 'settings', id: 'branding' }, changed);
    return settingsView();
  });
  app.post('/settings/cards', async (req) => {
    elevated(req);
    const body = cardLimitSchema.parse(req.body);
    await s.settings.set('cards', body, admin(req).id);
    await audit(req, 'settings.cards', { type: 'settings', id: 'cards' }, body);
    return settingsView();
  });
  app.post('/settings/currencies', async (req) => {
    elevated(req);
    const body = currencySettingsSchema.parse(req.body);
    await s.settings.set('currencies', body, admin(req).id);
    await audit(req, 'settings.currencies', { type: 'settings', id: 'currencies' }, body);
    return settingsView();
  });
  app.post('/settings/bepusdt', async (req) => {
    elevated(req);
    const body = bepusdtSchema.extend({ token: z.string().max(500).optional() }).parse(req.body);
    if (body.baseUrl && !/^https?:\/\/[^\s/]+/.test(body.baseUrl)) throw new AppError(400, 'invalid_url', 'API 地址必须以 http:// 或 https:// 开头');
    if (body.minAmount > body.maxAmount) throw new AppError(400, 'invalid_limits', '最小金额不能大于最大金额');
    const hasToken = body.token !== undefined ? body.token !== '' : Boolean(s.settings.secret('bepusdt', 'token'));
    if (body.enabled && (!body.baseUrl || !hasToken)) throw new AppError(400, 'bepusdt_incomplete', '启用前请填写 API 地址和对接令牌');
    await s.settings.set('bepusdt', body, admin(req).id);
    await audit(req, 'settings.bepusdt', { type: 'settings', id: 'bepusdt' }, strip(body, 'token'));
    return settingsView();
  });

  app.post('/settings/epay', async (req) => {
    elevated(req);
    const body = epaySchema.extend({ key: z.string().max(500).optional() }).parse(req.body);
    if (body.baseUrl && !/^https?:\/\/[^\s/]+/.test(body.baseUrl)) throw new AppError(400, 'invalid_url', '接口地址必须以 http:// 或 https:// 开头');
    if (body.minAmount > body.maxAmount) throw new AppError(400, 'invalid_limits', '最小金额不能大于最大金额');
    const hasKey = body.key !== undefined ? body.key !== '' : Boolean(s.settings.secret('epay', 'key'));
    if (body.enabled && (!body.baseUrl || !body.pid || !hasKey)) throw new AppError(400, 'epay_incomplete', '启用前请填写接口地址、商户 ID 和商户密钥');
    if (body.enabled && !Object.values(body.rates).some((r) => Number(r) > 0)) throw new AppError(400, 'epay_no_rate', '启用前请至少为一个币种填写汇率');
    await s.settings.set('epay', body, admin(req).id);
    await audit(req, 'settings.epay', { type: 'settings', id: 'epay' }, strip(body, 'key'));
    return settingsView();
  });

  // ---------- mail & audit ----------
  app.get('/emails', async (req) => {
    const q = z.object({ to: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(req.query);
    // Bodies hold live links and codes: admins see delivery status only.
    return { items: (await s.mailer.list({ to: q.to, limit: q.limit })).map((m) => ({ ...m, subject: redactSubject(m.subject), bodyText: null })) };
  });
  app.get('/audit', async (req) => {
    const q = page.parse(req.query);
    return s.admin.auditLog(q.limit, q.offset);
  });
}
