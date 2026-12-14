import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../app.ts';
import { AppError } from '../errors.ts';
import { WebhookVerificationError } from '../providers/types.ts';

// ---------- schemas ----------

export const country = z.string().length(2).toUpperCase();
export const currency = z.string().length(3).toUpperCase();
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
export const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
// Airwallex only accepts English characters in names.
const latinName = z.string().min(1).max(100).regex(/^[A-Za-z][A-Za-z .'-]*$/, 'English letters only');

const address = z.object({
  line1: z.string().min(1),
  line2: z.string().optional(),
  city: z.string().min(1),
  state: z.string().optional(),
  postcode: z.string().min(1),
  country,
});

const createUser = z.object({ email: z.email() });

const deposit = z.object({
  currency,
  amount: minor.positive(),
  /** External payment/top-up reference: makes the deposit idempotent. */
  reference: z.string().min(1).max(200),
});

/** Real-name identity (INDIVIDUAL cardholder, or upgrading a DELEGATE one). */
export const cardholderIdentity = z.object({
  mobileNumber: z.string().optional(),
  name: z.object({ firstName: latinName, middleName: latinName.optional(), lastName: latinName, title: z.string().optional() }),
  dateOfBirth: date,
  address,
  postalAddress: address.optional(),
  nationality: country.optional(),
  identification: z
    .object({
      type: z.enum(['PASSPORT', 'DRIVERS_LICENSE', 'ID_CARD']),
      number: z.string().min(1),
      country,
      expiryDate: date,
      state: z.string().optional(),
      gender: z.enum(['M', 'F']).optional(),
      frontFileId: z.string().optional(),
      backFileId: z.string().optional(),
    })
    .optional(),
  screeningConsent: z.literal(true, { error: 'The cardholder must consent to identity screening' }),
});

const base = { provider: z.string().optional(), email: z.email() };
export const createCardholder = z.preprocess(
  // Back-compat: requests without a type are INDIVIDUAL, as before.
  (v) => (v && typeof v === 'object' && !('type' in v) ? { ...v, type: 'INDIVIDUAL' } : v),
  z.discriminatedUnion('type', [
    z.object({ ...base, type: z.literal('DELEGATE'), mobileNumber: z.string().optional() }),
    cardholderIdentity.extend({ ...base, type: z.literal('INDIVIDUAL') }),
  ]),
);

const issueCard = z.object({
  cardholderId: z.uuid(),
  idempotencyKey: z.string().min(8).max(100),
  currency,
  fundingMode: z.enum(['PREFUNDED', 'WALLET']).optional(),
  amount: minor.positive().optional(),
  perTransactionLimit: minor.positive().optional(),
  singleUse: z.boolean().optional(),
  allowedMerchantCategories: z.array(z.string().regex(/^\d{4}$/)).max(200).optional(),
  allowedMerchantCountries: z.array(country).max(250).optional(),
  nickname: z.string().max(100).optional(),
  autoCloseDate: date.optional(),
  createdBy: z.string().min(1).max(200),
});

const topUp = z.object({ amount: minor.positive() });

const idParam = z.object({ id: z.uuid() });
const userParam = z.object({ userId: z.uuid() });

// ---------- /v1 (API key protected) ----------

export function registerApiRoutes(app: FastifyInstance, s: Services): void {
  // Users & balances
  app.post('/users', async (req, reply) => reply.status(201).send(await s.users.create(createUser.parse(req.body).email)));
  app.get('/users/:userId', async (req) => s.users.get(userParam.parse(req.params).userId));
  app.get('/users/:userId/balances', async (req) => {
    const { userId } = userParam.parse(req.params);
    await s.users.get(userId);
    return { balances: await s.wallet.balances(userId) };
  });
  // NOTE: in production, deposits come from your payment/top-up pipeline, not from clients.
  app.post('/users/:userId/deposits', async (req) => {
    const { userId } = userParam.parse(req.params);
    await s.users.get(userId);
    const body = deposit.parse(req.body);
    return s.wallet.deposit(userId, body.currency, body.amount, body.reference);
  });

  // Cardholders
  app.post('/users/:userId/cardholders', async (req, reply) => {
    const { userId } = userParam.parse(req.params);
    const { provider, ...input } = createCardholder.parse(req.body);
    if (provider && !s.providers.has(provider)) throw new AppError(400, 'unknown_provider', `Provider ${provider} is not enabled`);
    return reply.status(201).send(await s.cardholders.create(userId, input, provider));
  });
  app.get('/users/:userId/cardholders', async (req) => ({ items: await s.cardholders.listByUser(userParam.parse(req.params).userId) }));
  app.get('/cardholders/:id', async (req) => s.cardholders.get(idParam.parse(req.params).id));
  app.post('/cardholders/:id/refresh', async (req) => s.cardholders.refresh(idParam.parse(req.params).id));

  // Cards
  app.post('/users/:userId/cards', async (req, reply) => {
    const { userId } = userParam.parse(req.params);
    const card = await s.cards.issue(userId, issueCard.parse(req.body));
    return reply.status(201).send(card);
  });
  app.get('/users/:userId/cards', async (req) => ({ items: await s.cards.listByUser(userParam.parse(req.params).userId) }));
  app.get('/cards/:id', async (req) => s.cards.get(idParam.parse(req.params).id));
  app.post('/cards/:id/freeze', async (req) => s.cards.freeze(idParam.parse(req.params).id));
  app.post('/cards/:id/unfreeze', async (req) => s.cards.unfreeze(idParam.parse(req.params).id));
  app.post('/cards/:id/close', async (req) => s.cards.close(idParam.parse(req.params).id));
  app.post('/cards/:id/top-up', async (req) => s.cards.topUp(idParam.parse(req.params).id, topUp.parse(req.body).amount));
  // Transactions
  app.get('/cards/:id/transactions', async (req) => {
    const { id } = idParam.parse(req.params);
    await s.cards.get(id);
    return { items: await s.transactions.listByCard(id) };
  });
  app.post('/cards/:id/sync-transactions', async (req) => {
    const { id } = idParam.parse(req.params);
    const { from } = z.object({ from: z.iso.datetime({ offset: true }).optional() }).parse(req.body ?? {});
    return s.transactions.syncCard(id, from);
  });
  app.get('/users/:userId/transactions', async (req) => ({ items: await s.transactions.listByUser(userParam.parse(req.params).userId) }));
  app.get('/transactions/review', async () => ({ items: await s.transactions.listNeedingReview() }));
  app.get('/transactions/:id', async (req) => s.transactions.get(idParam.parse(req.params).id));

  app.get('/cards/:id/limits', async (req) => s.cards.remainingLimits(idParam.parse(req.params).id));
  app.get('/cards/:id/sensitive', async (req, reply) => {
    const lang = z.object({ lang: z.string().max(10).optional() }).parse(req.query).lang;
    const details = await s.cards.detailsDisplay(idParam.parse(req.params).id, { lang });
    // PCI: never cache; this response must not be logged by any proxy either.
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    return details;
  });
}

// ---------- /remote-auth (real-time authorization, called synchronously by the upstream) ----------

export function registerRemoteAuthRoutes(app: FastifyInstance, s: Services): void {
  app.post('/:provider', async (req, reply) => {
    const { provider } = z.object({ provider: z.string() }).parse(req.params);
    const handler = s.providers.has(provider) ? s.providers.get(provider).remoteAuth : undefined;
    if (!handler) return reply.status(404).send({ error: { code: 'remote_auth_not_enabled', message: provider } });

    const started = performance.now();
    let parsed;
    try {
      parsed = handler.parseRequest({ rawBody: typeof req.body === 'string' ? req.body : '', headers: req.headers });
    } catch (err) {
      // Unauthenticated: the upstream falls back to its default_action (configure DECLINED).
      req.log.warn({ err }, 'remote auth request rejected');
      const status = err instanceof WebhookVerificationError ? 401 : 400;
      return reply.status(status).send(handler.formatRejection(err instanceof Error ? err.message : 'invalid request'));
    }

    let decision;
    try {
      decision = await s.transactions.authorize(provider, parsed);
    } catch (err) {
      // Fail closed explicitly rather than relying on the upstream default action.
      req.log.error({ err, requestId: parsed.requestId }, 'remote auth processing failed; declining');
      decision = { approved: false, reason: 'processing_error' };
    }
    const ms = Math.round(performance.now() - started);
    req.log.info({ requestId: parsed.requestId, approved: decision.approved, reason: decision.reason, ms }, 'remote auth decision');
    return reply.status(200).send(handler.formatResponse(parsed, decision));
  });
}

// ---------- /webhooks (signature verified by the provider adapter) ----------

export function registerWebhookRoutes(app: FastifyInstance, s: Services): void {
  app.post('/:provider', async (req, reply) => {
    const { provider } = z.object({ provider: z.string() }).parse(req.params);
    if (!s.providers.has(provider)) return reply.status(404).send({ error: { code: 'unknown_provider', message: provider } });
    const rawBody = typeof req.body === 'string' ? req.body : '';
    const outcome = await s.webhooks.handle(provider, { rawBody, headers: req.headers });
    return { received: true, outcome };
  });
}
