// End-user web app API (/app/api/*). Session-cookie auth; every handler is scoped to the signed-in user.
// CSRF: cookie is SameSite=Lax and every state-changing request must be application/json, which a
// cross-site form cannot send without a CORS preflight (which we never allow).

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { z } from 'zod';
import type { Services } from '../app.ts';
import { AppError, notFound } from '../errors.ts';
import { maskEmail, SESSION_TTL_MS } from '../services/auth.ts';
import type { Card } from '../services/cards.ts';
import { productAllows, type CardProduct } from '../services/fees.ts';
import type { User } from '../services/users.ts';
import { KYC_DOC_KINDS } from '../services/kyc.ts';
import { tr } from '../i18n/index.ts';
import { hasStates, PICKER_COUNTRIES, PICKER_STATES, stateCode, STATES } from '../domain/regions.ts';
import { cardholderIdentity, country, currency, date, minor } from './routes.ts';

export const SESSION_COOKIE = 'vc_session';

export interface WebAppOptions {
  cookieSecure: boolean;
  devTools: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
    /** Raw session token (needed to elevate the session) and step-up expiry. */
    session?: { token: string; elevatedUntil: string | null };
  }
}

export const stepUpRequired = () => new AppError(403, 'step_up_required', '此操作需要二次验证');
export const isElevated = (req: FastifyRequest) => Boolean(req.session?.elevatedUntil && req.session.elevatedUntil > new Date().toISOString());

/** Shared by the user and admin APIs: no-store, JSON-only writes (CSRF), and session lookup. */
export function sessionHook(s: Services, isPublic: (url: string) => boolean) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return reply.status(415).send({ error: { code: 'json_required', message: 'Content-Type must be application/json' } });
    }
    const token = readCookie(req, SESSION_COOKIE);
    const info = await s.auth.authenticate(token);
    if (info && token) {
      req.user = info.user;
      req.session = { token, elevatedUntil: info.elevatedUntil };
    }
    if (!req.user && !isPublic(req.url)) return reply.status(401).send({ error: { code: 'unauthenticated', message: '请先登录' } });
  };
}

/** What a coupon code does for a card of this product / currency / kind (throws when it does not apply). */
async function couponQuoteWith(s: Services, userId: string, code: string | undefined, cur: string, product: CardProduct | null, singleUse: boolean) {
  const fee = await s.fees.issueFee(userId, product?.id ?? null, cur, singleUse);
  return s.cards.quoteCoupon(userId, code, { currency: cur, productId: product?.id ?? null, fee });
}

const pricingFor = async (s: Services, userId: string, cur: string) => {
  const p = await s.fees.pricing(userId, cur, (prod) => s.providers.issuable(s.cards.channelOf(prod)));
  // What each product can issue: the card kinds it offers (single-use also needs channel support)
  // and the amount range for each kind (the product's own, else the platform default).
  const kinds = (product: CardProduct | null) => {
    const channel = s.cards.channelOf(product);
    return {
      walletCards: s.providers.has(channel) && Boolean(s.providers.get(channel).remoteAuth),
      regular: productAllows(product, 'regular'),
      singleUse: productAllows(product, 'singleUse') && s.providers.singleUse(channel),
      ranges: { regular: s.cards.amountRange(product, 'regular'), singleUse: s.cards.amountRange(product, 'singleUse') },
      // The channel only issues real-name (INDIVIDUAL) cards.
      requireKyc: s.cardholders.policyOf(channel) === 'INDIVIDUAL',
    };
  };
  return {
    ...p,
    defaults: kinds(null),
    products: await Promise.all(p.products.map(async (prod) => {
      const k = kinds(await s.fees.getProduct(prod.id));
      return { ...prod, ...k, requireKyc: prod.requireKyc || k.requireKyc };
    })),
  };
};

const credentials = z.object({
  email: z.email('请输入有效的邮箱'),
  password: z.string().min(1, '请输入密码').max(128),
});

const issueCard = z.object({
  idempotencyKey: z.string().min(8).max(100).default(() => randomUUID()),
  currency,
  fundingMode: z.enum(['PREFUNDED', 'WALLET']).default('PREFUNDED'),
  amount: minor.positive().optional(),
  perTransactionLimit: minor.positive().optional(),
  singleUse: z.boolean().optional(),
  nickname: z.string().trim().max(40).optional(),
  productId: z.uuid().optional(),
  couponCode: z.string().trim().max(40).optional(),
});
const code = z.object({ code: z.string().trim().regex(/^[0-9]{6}$/, '请输入 6 位验证码') });
const linkToken = z.object({ token: z.string().min(20).max(200) });

const idParam = z.object({ id: z.uuid() });

/** Platform KYC: complete identity incl. the ID document, plus the document images (base64). */
const kycSubmission = cardholderIdentity
  .omit({ identification: true })
  .extend({
    nationality: country,
    identification: z.object({
      type: z.enum(['PASSPORT', 'ID_CARD', 'DRIVERS_LICENSE']),
      number: z.string().trim().min(3, '请填写证件号码').max(40).regex(/^[A-Za-z0-9 -]+$/, '证件号码格式不正确'),
      country,
      expiryDate: date,
    }),
    documents: z
      .array(z.object({ kind: z.enum(KYC_DOC_KINDS), data: z.base64().max(7_000_000, '图片过大') }))
      .min(1)
      .max(KYC_DOC_KINDS.length),
  });
export const KYC_BODY_LIMIT = 30 * 1024 * 1024;

export function readCookie(req: FastifyRequest, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function registerAppRoutes(app: FastifyInstance, s: Services, opts: WebAppOptions): void {
  const setSession = (reply: FastifyReply, token: string) =>
    reply.header(
      'Set-Cookie',
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}${opts.cookieSecure ? '; Secure' : ''}`,
    );
  const clearSession = (reply: FastifyReply) =>
    reply.header('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${opts.cookieSecure ? '; Secure' : ''}`);

  const PUBLIC = ['/app/api/auth/'];
  app.addHook('onRequest', sessionHook(s, (url) => PUBLIC.some((p) => url.startsWith(p))));

  const me = (req: FastifyRequest): User => req.user!;
  const couponQuote = (userId: string, code: string | undefined, cur: string, product: CardProduct | null, singleUse: boolean) =>
    couponQuoteWith(s, userId, code, cur, product, singleUse);
  const verified = (req: FastifyRequest): User => {
    const u = me(req);
    if (!u.emailVerified) throw new AppError(403, 'email_not_verified', '请先验证邮箱');
    return u;
  };
  const ownCard = async (req: FastifyRequest, id: string): Promise<Card> => {
    const card = await s.cards.get(id);
    if (card.userId !== me(req).id) throw notFound('Card');
    return card;
  };

  // ---------- auth ----------
  app.post('/auth/register', async (req, reply) => {
    const { email, password } = credentials.parse(req.body);
    const { user, token } = await s.auth.register(email, password, req.ip);
    setSession(reply, token);
    return reply.status(201).send({ user });
  });
  app.post('/auth/login', async (req, reply) => {
    const { email, password } = credentials.parse(req.body);
    const { user, token } = await s.auth.login(email, password, req.ip);
    setSession(reply, token);
    return { user };
  });
  app.post('/auth/logout', async (req, reply) => {
    await s.auth.logout(readCookie(req, SESSION_COOKIE));
    clearSession(reply);
    return { ok: true };
  });

  app.post('/auth/verify-email', async (req) => ({ user: await s.auth.verifyEmail(linkToken.parse(req.body).token) }));
  app.post('/auth/forgot', async (req) => {
    const { email } = z.object({ email: z.email('请输入有效的邮箱') }).parse(req.body);
    await s.auth.requestPasswordReset(email, req.ip);
    // Same answer whether or not the account exists.
    return { ok: true };
  });
  app.post('/auth/reset', async (req, reply) => {
    const body = z.object({ token: z.string().min(20).max(200), password: z.string().min(1).max(128) }).parse(req.body);
    const { user, token } = await s.auth.resetPassword(body.token, body.password);
    setSession(reply, token);
    return { user };
  });
  app.post('/me/resend-verification', async (req) => {
    const user = me(req);
    if (user.emailVerified) return { ok: true, alreadyVerified: true };
    await s.auth.sendVerificationEmail(user);
    return { ok: true };
  });

  // ---------- second factor ----------
  app.post('/step-up/start', async (req) => {
    const body = z.object({ method: z.enum(['totp', 'security_password', 'email']).optional() }).parse(req.body ?? {});
    return s.auth.startStepUp(me(req), body.method);
  });
  app.post('/step-up/verify', async (req) => {
    const body = z
      .union([
        code.extend({ method: z.enum(['totp', 'email']).optional() }),
        z.object({ securityPassword: z.string().min(1, '请输入二次密码').max(128) }),
        z.object({ password: z.string().min(1, '请输入密码').max(128) }),
      ])
      .parse(req.body);
    if ('securityPassword' in body) return s.auth.verifyStepUpSecurityPassword(me(req), req.session!.token, body.securityPassword);
    return 'password' in body
      ? s.auth.verifyStepUpPassword(me(req), req.session!.token, body.password)
      : await s.auth.verifyStepUp(me(req), req.session!.token, body.code, body.method);
  });
  // Second password (二次密码): another way to pass step-up, set and removed after a step-up.
  app.post('/2fa/security-password', async (req) => {
    if (!isElevated(req)) throw stepUpRequired();
    const body = z.object({ password: z.string().max(128) }).parse(req.body);
    return { user: await s.auth.setSecurityPassword(me(req), body.password) };
  });
  app.post('/2fa/security-password/remove', async (req) => {
    if (!isElevated(req)) throw stepUpRequired();
    return { user: await s.auth.removeSecurityPassword(me(req)) };
  });
  app.post('/2fa/totp/setup', async (req) => {
    if (!isElevated(req)) throw stepUpRequired();
    return s.auth.beginTotpSetup(me(req));
  });
  app.post('/2fa/totp/confirm', async (req) => ({ user: await s.auth.confirmTotpSetup(me(req), req.session!.token, code.parse(req.body).code) }));
  app.post('/2fa/totp/disable', async (req) => {
    if (!isElevated(req)) throw stepUpRequired();
    return { user: await s.auth.disableTotp(me(req)) };
  });

  /**
   * The user's real-name state. Platform approval is not the end: until the issuer has verified the
   * identity too, `issuer` says where that stands (and carries a liveness link when one is asked for).
   */
  async function kycView(userId: string, fresh = false) {
    const k = await s.kyc.state(userId);
    return k.status === 'APPROVED' ? { ...k, issuer: await s.cardholders.issuerVerification(userId, { fresh }) } : k;
  }

  // ---------- profile ----------
  app.get('/me', async (req) => {
    const user = me(req);
    return {
      user,
      elevatedUntil: isElevated(req) ? req.session!.elevatedUntil : null,
      cardholder: await s.cardholders.active(user.id),
      kyc: await kycView(user.id),
      balances: await s.wallet.balances(user.id),
      features: {
        devTools: opts.devTools,
        // Per product in /pricing (walletCards); this is "any channel that can issue supports it".
        walletCards: s.channels.issuableNames().some((n) => s.providers.get(n).remoteAuth !== undefined),
        deposits: s.deposits.options().available,
      },
      cardQuota: await s.cards.cardQuota(user.id),
      // Users an admin made a referrer (分佣者) see their referral panel.
      referral: ((r) => (r.commissionBps !== null || r.referrals > 0 ? { commissionBps: r.commissionBps, referrals: r.referrals, earned: r.earned } : null))(await s.referrals.info(user.id)),
      currencies: { card: (s.settings.get('currencies')).card, deposit: s.deposits.options().currencies },
    };
  });
  // Real-name verification (optional, platform-level): reviewed by staff, then pushed to every channel.
  // Until approved, cards are non-personalized.
  app.get('/kyc', async (req) => kycView(me(req).id));
  /** State / province choices per country for the address form; other countries take no state. */
  app.get('/regions', async () => ({ states: PICKER_STATES }));
  app.post('/kyc', { bodyLimit: KYC_BODY_LIMIT }, async (req, reply) => {
    const user = verified(req);
    const { documents, ...identity } = kycSubmission.parse(req.body);
    // US / CA pick the state from a list; other countries type it. Where the issuer validates state codes
    // (countries with a list in regions.ts) it is stored as the code; elsewhere as typed, and optional.
    const addr = identity.address;
    const typed = addr.state?.trim() ?? '';
    if (hasStates(addr.country)) {
      const code = stateCode(addr.country, typed);
      if (!code) {
        throw new AppError(400, 'invalid_state', PICKER_COUNTRIES.includes(addr.country)
          ? '请选择正确的州/省'
          : `请填写正确的州/省，英文名或代码：${STATES[addr.country]!.map((x) => x.code).join('、')}`);
      }
      addr.state = code;
    } else if (typed) {
      if (typed.length > 100) throw new AppError(400, 'invalid_state', '州/省最多 100 个字');
      addr.state = typed;
    } else {
      delete addr.state;
    }
    if (identity.identification.expiryDate <= new Date().toISOString().slice(0, 10)) throw new AppError(400, 'kyc_document_expired', '证件已过期');
    await s.kyc.submit(user.id, identity, documents.map((d) => ({ kind: d.kind, data: Buffer.from(d.data, 'base64') })));
    return reply.status(201).send(await kycView(user.id));
  });
  app.post('/cardholder/refresh', async (req) => {
    const user = me(req);
    const ch = await s.cardholders.active(user.id);
    if (!ch) throw notFound('Cardholder');
    const cardholder = await s.cardholders.refresh(ch.id);
    return { cardholder, kyc: await kycView(user.id, true) };
  });

  app.get('/pricing', async (req) => {
    const { currency: cur } = z.object({ currency: currency.default('USD') }).parse(req.query);
    return pricingFor(s, me(req).id, cur);
  });

  // ---------- cards ----------
  app.get('/cards', async (req) => ({ items: await s.cards.listByUser(me(req).id) }));
  app.post('/cards', async (req, reply) => {
    const user = verified(req);
    const body = issueCard.parse(req.body);
    if (!((s.settings.get('currencies')).card as readonly string[]).includes(body.currency)) {
      throw new AppError(400, 'currency_unsupported', `暂不支持开 ${body.currency} 卡`);
    }
    // The product decides the channel. No KYC needed to start: a cardholder is created on that
    // channel on first issue (real-name if the user passed platform KYC, else non-personalized).
    const product = await s.cards.resolveProduct(body.productId);
    if (product?.requireKyc && (await s.kyc.state(user.id)).status !== 'APPROVED') {
      throw new AppError(403, 'kyc_required', `「${product.name}」需要完成实名认证后才能开卡`);
    }
    // A bad coupon is refused before anything is created upstream (checked again when issuing).
    await couponQuote(user.id, body.couponCode, body.currency, product, Boolean(body.singleUse));
    const ch = await s.cardholders.ensureForUser(user.id, user.email, s.cards.channelOf(product));
    const card = await s.cards.issue(user.id, { ...body, productId: product?.id, cardholderId: ch.id, createdBy: user.email });
    return reply.status(201).send(card);
  });
  /** Preview a card-issue coupon for the card being configured. */
  app.get('/coupons/check', async (req) => {
    const q = z.object({ code: z.string().trim().min(1, '请输入券码').max(40), currency, productId: z.uuid().optional(), singleUse: z.enum(['0', '1']).optional() }).parse(req.query);
    const product = await s.cards.resolveProduct(q.productId);
    const quote = (await couponQuote(me(req).id, q.code, q.currency, product, q.singleUse === '1'))!;
    const c = quote.coupon;
    return {
      code: c.code, name: c.name, discountType: c.discountType, amount: c.amount, percentBps: c.percentBps, currency: c.currency,
      expiresAt: c.expiresAt, feeBefore: quote.feeBefore, discount: quote.discount, fee: quote.feeBefore - quote.discount,
    };
  });
  /** The signed-in user's referrals and commission (for users an admin made a referrer). */
  app.get('/referrals', async (req) => {
    const user = me(req);
    const info = await s.referrals.info(user.id);
    return {
      commissionBps: info.commissionBps,
      referrals: info.referrals,
      earned: info.earned,
      users: (await s.referrals.referralsOf(user.id, 50)).map((u) => ({ email: maskEmail(u.email), referredAt: u.referredAt, earned: u.earned })),
      commissions: (await s.referrals.commissionsOf(user.id, 50) as Array<Record<string, unknown>>).map(({ userId: _u, cardId: _c, userEmail, ...c }) => ({ ...c, userEmail: maskEmail(String(userEmail)) })),
      coupons: (await s.coupons.list()).filter((c) => c.referrerId === user.id && c.enabled).map((c) => ({ code: c.code, name: c.name, discountType: c.discountType, amount: c.amount, percentBps: c.percentBps, currency: c.currency, used: c.used, maxUses: c.maxUses, expiresAt: c.expiresAt })),
    };
  });
  app.get('/cards/:id', async (req) => ownCard(req, idParam.parse(req.params).id));
  app.post('/cards/:id/freeze', async (req) => s.cards.freeze((await ownCard(req, idParam.parse(req.params).id)).id));
  app.post('/cards/:id/unfreeze', async (req) => s.cards.unfreeze((await ownCard(req, idParam.parse(req.params).id)).id));
  app.post('/cards/:id/close', async (req) => s.cards.close((await ownCard(req, idParam.parse(req.params).id)).id));
  app.post('/cards/:id/top-up', async (req) => {
    const card = await ownCard(req, idParam.parse(req.params).id);
    return s.cards.topUp(card.id, z.object({ amount: minor.positive() }).parse(req.body).amount);
  });
  app.get('/cards/:id/limits', async (req) => s.cards.remainingLimits((await ownCard(req, idParam.parse(req.params).id)).id));
  app.get('/cards/:id/sensitive', async (req, reply) => {
    const card = await ownCard(req, idParam.parse(req.params).id);
    // Card number / CVV only after a fresh second factor (5 min window).
    if (!isElevated(req)) throw stepUpRequired();
    // Either a one-minute secure-iframe URL (preferred) or raw details: never cache either.
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    return s.cards.detailsDisplay(card.id, { lang: 'zh' });
  });
  app.get('/cards/:id/transactions', async (req) => ({ items: await s.transactions.listByCard((await ownCard(req, idParam.parse(req.params).id)).id) }));
  app.post('/cards/:id/sync', async (req) => s.transactions.syncCard((await ownCard(req, idParam.parse(req.params).id)).id));

  // ---------- wallet top-up (payment gateway) ----------
  app.get('/deposits/options', async () => {
    const o = s.deposits.options();
    return { ...o, label: o.label && tr(o.label), methods: o.methods.map((m) => ({ ...m, label: tr(m.label) })) };
  });
  app.get('/deposits', async (req) => ({ items: await s.deposits.listByUser(me(req).id) }));
  app.post('/deposits', async (req, reply) => {
    const user = verified(req);
    const body = z.object({ currency, amount: minor.positive().max(1_000_000_000), method: z.string().max(60).optional() }).parse(req.body);
    const device = /Mobile|Android|iPhone|iPad/i.test(String(req.headers['user-agent'] ?? '')) ? 'mobile' : 'pc';
    return reply.status(201).send(await s.deposits.create(user.id, body.currency, body.amount, body.method, { ip: req.ip, device }));
  });
  const ownDeposit = async (req: FastifyRequest) => {
    const order = await s.deposits.get(idParam.parse(req.params).id);
    if (order.userId !== me(req).id) throw notFound('Deposit order');
    return order;
  };
  app.get('/deposits/:id', async (req) => {
    const order = await ownDeposit(req);
    const payQr = order.status === 'PENDING' && order.payAddress
      ? `data:image/svg+xml;base64,${Buffer.from(await QRCode.toString(order.payAddress, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })).toString('base64')}`
      : null;
    return { ...order, payQr };
  });

  app.get('/transactions', async (req) => {
    const user = me(req);
    const cards = new Map((await s.cards.listByUser(user.id)).map((c) => [c.id, c]));
    return {
      items: (await s.transactions.listByUser(user.id)).map((t) => ({ ...t, card: { nickname: cards.get(t.cardId)?.nickname ?? null, maskedPan: cards.get(t.cardId)?.maskedPan ?? null } })),
    };
  });

  // ---------- local demo helpers ----------
  if (opts.devTools) {
    app.post('/dev/deposit', async (req) => {
      const body = z.object({ currency, amount: minor.positive().max(100_000_000) }).parse(req.body);
      return s.devtools.deposit(me(req).id, body.currency, body.amount);
    });
    app.post('/dev/cards/:id/simulate', async (req) => {
      const card = await ownCard(req, idParam.parse(req.params).id);
      const body = z
        .object({
          amount: minor.positive(),
          merchantName: z.string().trim().min(1).max(60),
          merchantCurrency: currency.optional(),
          mcc: z.string().regex(/^\d{4}$/),
          outcome: z.enum(['clear', 'pending', 'reverse', 'refund']).default('clear'),
        })
        .parse(req.body);
      return s.devtools.simulate(me(req).id, card.id, body);
    });
    // Mock gateway only: pretend the payment arrived.
    app.post('/dev/deposits/:id/simulate-paid', async (req) => {
      const order = await ownDeposit(req);
      if (order.gateway !== 'mock') throw new AppError(400, 'not_mock', '只有模拟支付订单可以模拟到账');
      return s.deposits.markPaid(order.id, { txId: `dev-${randomUUID().slice(0, 8)}`, paidBy: 'gateway' });
    });
    // Local mail viewer: no SMTP in dev, so verification / reset / OTP emails are read here.
    app.get('/dev/outbox', async (req) => ({ items: await s.mailer.list({ to: me(req).email, limit: 20 }) }));
  }
}
