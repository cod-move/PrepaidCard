// Card-issue coupons (开卡券), referrer binding through a coupon, and one-level commission on the
// fees referred users pay.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices, type Services } from '../src/app.ts';
import type { Db } from '../src/db/database.ts';
import { testDb } from './db.ts';
import { buildServer } from '../src/http/server.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';
import { ProviderError } from '../src/providers/types.ts';

let app: FastifyInstance;
let services: Services;
let db: Db;
let mock: MockAdapter;

beforeEach(async () => {
  db = await testDb();
  mock = new MockAdapter();
  app = await buildServer({
    apiKey: 'k'.repeat(16),
    logger: false,
    webApp: { cookieSecure: false, devTools: true },
    services: async () => (services = await buildServices(db, new ProviderRegistry([mock], 'mock'), undefined, { enableDevTools: true })),
  });
});

function client() {
  let cookie = '';
  return async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const full = url.startsWith('/admin/') ? `/admin/api${url.slice(6)}` : `/app/api${url}`;
    const res = await app.inject({
      method, url: full,
      headers: { ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      payload: method === 'POST' ? JSON.stringify(payload ?? {}) : undefined,
    });
    const set = res.headers['set-cookie'];
    if (set) cookie = String(set).split(';')[0]!;
    return res;
  };
}
type Client = ReturnType<typeof client>;

const lastMail = async (to: string) => (await services.mailer.list({ to, limit: 1 }))[0]!;

async function user(): Promise<{ c: Client; email: string; id: string }> {
  const c = client();
  const email = `${randomUUID()}@example.com`;
  const res = await c('POST', '/auth/register', { email, password: 'passw0rd!' });
  const token = /token=([A-Za-z0-9_-]+)/.exec((await lastMail(email)).bodyText!)![1];
  await c('POST', '/auth/verify-email', { token });
  return { c, email, id: res.json().user.id };
}

async function admin(): Promise<Client> {
  const a = await user();
  await services.users.setRole(a.id, 'admin');
  await a.c('POST', '/step-up/start');
  const code = /([0-9]{6})/.exec((await lastMail(a.email)).bodyText!)![1];
  await a.c('POST', '/step-up/verify', { code });
  return a.c;
}

const ok = async (p: Promise<{ statusCode: number; body: string; json: () => any }>, status = 200) => {
  const res = await p;
  assert.equal(res.statusCode, status, res.body);
  return res.json();
};
const available = async (id: string) => (await services.wallet.balance(id, 'USD')).available;
const earned = async (id: string) => (await services.referrals.info(id)).earned.find((e) => e.currency === 'USD')?.amount ?? 0;

describe('card-issue coupons', () => {
  it('admins create coupons; users preview and use them within their limits', async () => {
    await services.fees.upsertRule({ kind: 'ISSUE', currency: 'USD', fixedAmount: 500 });
    const a = await admin();
    assert.equal((await a('POST', '/admin/coupons', { code: 'x', name: 'bad', discountType: 'FREE' })).json().error.code, 'invalid_coupon_code');
    assert.equal((await a('POST', '/admin/coupons', { code: 'FIX', name: 'f', discountType: 'FIXED', amount: 200 })).json().error.code, 'invalid_coupon');
    const free = await ok(a('POST', '/admin/coupons', { code: 'free-card', name: '免开卡费', discountType: 'FREE', maxUses: 2 }), 201);
    assert.equal(free.code, 'FREE-CARD');
    await ok(a('POST', '/admin/coupons', { code: 'FIX200', name: '减 2 美元', discountType: 'FIXED', amount: 200, currency: 'USD' }), 201);
    await ok(a('POST', '/admin/coupons', { code: 'HALF', name: '五折', discountType: 'PERCENT', percentBps: 5_000, perUserLimit: 0 }), 201);
    assert.equal((await a('POST', '/admin/coupons', { code: 'half', name: 'dup', discountType: 'FREE' })).json().error.code, 'coupon_exists');

    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const check = (code: string) => u.c('GET', `/coupons/check?code=${code}&currency=USD`);
    assert.deepEqual(((await ok(check('free-card'))) as any).fee, 0);
    assert.deepEqual([(await ok(check('FIX200'))).discount, (await ok(check('HALF'))).fee], [200, 250]);
    assert.equal((await check('NOPE')).json().error.code, 'coupon_not_found');

    const issue = (c: Client, couponCode?: string) => c('POST', '/cards', { currency: 'USD', amount: 1_000, couponCode });
    const card = await ok(issue(u.c, 'free-card'), 201);
    assert.equal(card.issueFee, 0);
    assert.equal(card.couponId, free.id);
    assert.equal(await available(u.id), 9_000, 'no issue fee charged');
    assert.equal((await issue(u.c, 'FREE-CARD')).json().error.code, 'coupon_user_limit');
    assert.equal((await ok(issue(u.c, 'HALF'), 201)).issueFee, 250);
    assert.equal((await ok(issue(u.c, 'HALF'), 201)).issueFee, 250, 'no per-user limit');

    // A card that fails to issue gives its use back.
    const v = await user();
    await v.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const orig = mock.createCard.bind(mock);
    mock.createCard = async () => { throw new ProviderError({ provider: 'mock', message: 'rejected', httpStatus: 400, retryable: false }); };
    assert.equal((await issue(v.c, 'FREE-CARD')).statusCode, 424);
    mock.createCard = orig;
    assert.equal((await services.coupons.get(free.id)).used, 1);
    await ok(issue(v.c, 'FREE-CARD'), 201);
    const w = await user();
    await w.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    assert.equal((await issue(w.c, 'FREE-CARD')).json().error.code, 'coupon_used_up');

    await ok(a('POST', `/admin/coupons/${free.id}/disable`));
    assert.equal((await check('FREE-CARD')).json().error.code, 'coupon_disabled');
    const reds = await ok(a('GET', `/admin/coupons/${free.id}/redemptions`));
    assert.equal(reds.items.length, 3);
    assert.equal(reds.items.filter((r: any) => r.releasedAt).length, 1);
  });

  it('respects currency, product and dates', async () => {
    const p = await services.fees.saveProduct({ name: 'P', provider: 'mock' });
    const c1 = await services.coupons.save({ code: 'EURONLY', name: 'e', discountType: 'FREE', currency: 'EUR' });
    const c2 = await services.coupons.save({ code: 'PONLY', name: 'p', discountType: 'FREE', productId: p.id });
    const c3 = await services.coupons.save({ code: 'LATER', name: 'l', discountType: 'FREE', startsAt: '2999-01-01T00:00:00.000Z' });
    const c4 = await services.coupons.save({ code: 'OLD', name: 'o', discountType: 'FREE', expiresAt: '2000-01-01T00:00:00.000Z' });
    const u = await user();
    const q = async (code: string, productId: string | null = null) => {
      try { await services.coupons.quote(u.id, code, { currency: 'USD', productId, fee: 100 }); return 'ok'; } catch (e) { return (e as { code: string }).code; }
    };
    assert.deepEqual(await Promise.all([q(c1.code), q(c2.code), q(c2.code, p.id), q(c3.code), q(c4.code)]), ['coupon_currency', 'coupon_product', 'ok', 'coupon_not_started', 'coupon_expired']);
  });
});

describe('referrers and commission', () => {
  it('a coupon binds its referrer, who then earns on the referral\'s fees; refunds claw back', async () => {
    await services.fees.upsertRule({ kind: 'ISSUE', currency: 'USD', fixedAmount: 500 });
    await services.fees.upsertRule({ kind: 'DEPOSIT', currency: 'USD', rateBps: 100 });
    const a = await admin();
    const r = await user();
    await ok(a('POST', `/admin/users/${r.id}/referral`, { commissionBps: 2_000 }));
    const coupon = await ok(a('POST', '/admin/coupons', { code: 'R20', name: '推广券', discountType: 'PERCENT', percentBps: 2_000, referrerEmail: r.email }), 201);
    assert.equal(coupon.referrerEmail, r.email);

    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 }); // fee 100, before binding: no commission
    assert.equal(await earned(r.id), 0);
    const first = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 1_000, couponCode: 'R20' }), 201);
    assert.equal(first.issueFee, 400);
    assert.equal((await services.referrals.info(u.id)).referrer?.id, r.id, 'bound by the coupon');
    assert.equal(await earned(r.id), 80, '20% of the 400 issue fee paid');
    assert.equal(await available(r.id), 80, 'paid into the referrer wallet');

    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 }); // fee 100 → 20
    assert.equal(await earned(r.id), 100);

    // Issue fee refunded when the card fails: the commission on it is clawed back.
    mock.createCard = async () => { throw new ProviderError({ provider: 'mock', message: 'rejected', httpStatus: 400, retryable: false }); };
    assert.equal((await u.c('POST', '/cards', { currency: 'USD', amount: 1_000 })).statusCode, 424);
    assert.equal(await earned(r.id), 100, '+100 then -100');
    const kinds = (await ok(a('GET', `/admin/users/${r.id}`))).commissions.map((c: any) => [c.kind, c.amount]);
    assert.deepEqual(kinds, [['issue', -100], ['issue', 100], ['deposit', 20], ['issue', 80]]);

    // Another referrer's coupon does not take the user over.
    const r2 = await user();
    await services.coupons.save({ code: 'RTWO', name: 'r2', discountType: 'FREE', referrerId: r2.id });
    mock.createCard = MockAdapter.prototype.createCard.bind(mock);
    await ok(u.c('POST', '/cards', { currency: 'USD', amount: 1_000, couponCode: 'RTWO' }), 201);
    assert.equal((await services.referrals.info(u.id)).referrer?.id, r.id);

    // The referrer's own view masks emails; the overview totals the commission paid.
    const mine = await ok(r.c('GET', '/referrals'));
    assert.deepEqual([mine.commissionBps, mine.referrals, mine.earned], [2_000, 1, [{ currency: 'USD', amount: 100 }]]);
    assert.ok(!mine.users[0].email.includes(u.email.split('@')[0]!.slice(1, 7)));
    assert.deepEqual(mine.coupons.map((c: any) => c.code), ['R20']);
    assert.ok((await ok(r.c('GET', '/me'))).referral);
    assert.equal((await ok(u.c('GET', '/me'))).referral, null);
    assert.deepEqual((await ok(a('GET', '/admin/overview'))).commissionPaid, [{ currency: 'USD', amount: 100 }]);
  });

  it('admins set or clear a referrer; no self or mutual referral', async () => {
    const a = await admin();
    const x = await user();
    const y = await user();
    assert.equal((await a('POST', `/admin/users/${x.id}/referral`, { referrerEmail: x.email })).json().error.code, 'self_referral');
    await ok(a('POST', `/admin/users/${x.id}/referral`, { referrerEmail: y.email }));
    assert.equal((await a('POST', `/admin/users/${y.id}/referral`, { referrerEmail: x.email })).json().error.code, 'referral_cycle');
    assert.equal((await a('POST', `/admin/users/${x.id}/referral`, { referrerEmail: 'nobody@example.com' })).statusCode, 404);
    assert.equal((await ok(a('POST', `/admin/users/${x.id}/referral`, { referrerEmail: null }))).referrer, null);
    const plain = await user();
    assert.equal((await plain.c('POST', `/admin/users/${x.id}/referral`, { commissionBps: 100 })).statusCode, 403);
  });
});
