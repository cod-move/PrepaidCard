// Email verification, password reset, step-up before revealing card details, TOTP, rate limits,
// card products & fees, and the admin console API.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices, type Services } from '../src/app.ts';
import { testDb } from './db.ts';
import { buildServer } from '../src/http/server.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';
import { ProviderError } from '../src/providers/types.ts';
import { currentStep, totpAt } from '../src/security/totp.ts';

let app: FastifyInstance;
let services: Services;

beforeEach(async () => {
  const db = await testDb();
  app = await buildServer({
    apiKey: 'k'.repeat(16),
    logger: false,
    webApp: { cookieSecure: false, devTools: true },
    services: async () => (services = await buildServices(db, new ProviderRegistry([new MockAdapter()], 'mock'), undefined, { enableDevTools: true })),
  });
});

const PW = 'passw0rd!';

/** Minimal browser keeping the session cookie. Paths starting with /admin hit the admin API. */
function client() {
  let cookie = '';
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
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
  return call;
}
type Client = ReturnType<typeof client>;

const lastMail = async (to: string) => (await services.mailer.list({ to, limit: 1 }))[0]!;
const linkToken = async (to: string) => /token=([A-Za-z0-9_-]+)/.exec((await lastMail(to)).bodyText!)![1]!;
const otp = async (to: string) => /([0-9]{6})/.exec((await lastMail(to)).bodyText!)![1]!;

async function register(verify = true): Promise<{ c: Client; email: string; id: string }> {
  const c = client();
  const email = `${randomUUID()}@example.com`;
  const res = await c('POST', '/auth/register', { email, password: PW });
  assert.equal(res.statusCode, 201, res.body);
  if (verify) assert.equal((await c('POST', '/auth/verify-email', { token: await linkToken(email) })).statusCode, 200);
  return { c, email, id: res.json().user.id };
}

async function stepUp(c: Client, email: string) {
  assert.equal((await c('POST', '/step-up/start')).json().method, 'email');
  const res = await c('POST', '/step-up/verify', { code: await otp(email) });
  assert.equal(res.statusCode, 200, res.body);
}

async function admin() {
  const a = await register();
  await services.users.setRole(a.id, 'admin');
  return a;
}

const kyc = {
  type: 'INDIVIDUAL', email: 'a@example.com', name: { firstName: 'San', lastName: 'Zhang' }, dateOfBirth: '1990-02-03',
  address: { line1: '1 Main St', city: 'NYC', postcode: '10001', country: 'US' }, screeningConsent: true,
};

describe('email verification', () => {
  it('blocks KYC until the email is verified; link works once', async () => {
    const { c, email } = await register(false);
    assert.equal((await c('GET', '/me')).json().user.emailVerified, false);
    assert.equal((await c('POST', '/kyc', {})).json().error.code, 'email_not_verified');

    const token = await linkToken(email);
    assert.equal((await c('POST', '/auth/verify-email', { token })).json().user.emailVerified, true);
    assert.equal((await c('POST', '/auth/verify-email', { token })).json().error.code, 'invalid_token');
    assert.equal((await c('POST', '/kyc', {})).statusCode, 400, 'past the email gate, only validation remains');
  });

  it('can resend the verification email', async () => {
    const { c, email } = await register(false);
    const first = await linkToken(email);
    await c('POST', '/me/resend-verification');
    assert.notEqual(await linkToken(email), first);
  });
});

describe('password reset', () => {
  it('does not reveal whether an account exists', async () => {
    const res = await client()('POST', '/auth/forgot', { email: 'nobody@example.com' });
    assert.deepEqual(res.json(), { ok: true });
    assert.equal((await services.mailer.list({ to: 'nobody@example.com' })).length, 0);
  });

  it('resets the password, signs out other sessions and burns the link', async () => {
    const { c: old, email } = await register();
    const fresh = client();
    assert.deepEqual((await fresh('POST', '/auth/forgot', { email })).json(), { ok: true });
    const token = await linkToken(email);

    assert.equal((await fresh('POST', '/auth/reset', { token, password: 'short' })).json().error.code, 'weak_password');
    assert.equal((await fresh('POST', '/auth/reset', { token, password: 'n3w-passw0rd' })).statusCode, 200);
    assert.equal((await fresh('GET', '/me')).statusCode, 200);
    assert.equal((await old('GET', '/me')).statusCode, 401);
    assert.equal((await fresh('POST', '/auth/reset', { token, password: 'an0ther-pass' })).json().error.code, 'invalid_token');

    assert.equal((await client()('POST', '/auth/login', { email, password: PW })).statusCode, 401);
    assert.equal((await client()('POST', '/auth/login', { email, password: 'n3w-passw0rd' })).statusCode, 200);
    assert.equal((await lastMail(email)).purpose, 'password_changed');
  });
});

describe('step-up before revealing card details', () => {
  async function withCard() {
    const u = await register();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const card = (await u.c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    return { ...u, card };
  }

  it('requires an email code, then allows reveal for the session', async () => {
    const { c, email, card } = await withCard();
    assert.equal((await c('GET', `/cards/${card.id}/sensitive`)).json().error.code, 'step_up_required');

    const start = (await c('POST', '/step-up/start')).json();
    assert.equal(start.method, 'email');
    assert.match(start.destination, /\*/);
    assert.equal((await c('POST', '/step-up/verify', { code: '000000' === await otp(email) ? '111111' : '000000' })).json().error.code, 'invalid_code');
    assert.equal((await c('POST', '/step-up/verify', { code: await otp(email) })).statusCode, 200);

    const details = (await c('GET', `/cards/${card.id}/sensitive`)).json();
    assert.match(details.pan, /^[0-9]{16}$/);
    assert.ok((await c('GET', '/me')).json().elevatedUntil);

    // Elevation belongs to the session, not the user.
    const other = client();
    await other('POST', '/auth/login', { email, password: PW });
    assert.equal((await other('GET', `/cards/${card.id}/sensitive`)).statusCode, 403);
  });

  it('locks the code after too many wrong attempts', async () => {
    const { c, email } = await withCard();
    await c('POST', '/step-up/start');
    const good = await otp(email);
    const bad = good === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i++) await c('POST', '/step-up/verify', { code: bad });
    assert.equal((await c('POST', '/step-up/verify', { code: good })).json().error.code, 'code_locked');
  });

  it('uses the authenticator app once TOTP is enabled', async () => {
    const { c, email, card } = await withCard();
    assert.equal((await c('POST', '/2fa/totp/setup')).json().error.code, 'step_up_required');
    await stepUp(c, email);

    const setup = (await c('POST', '/2fa/totp/setup')).json();
    assert.match(setup.qrDataUrl, /^data:image\/svg\+xml;base64,/);
    assert.equal((await c('POST', '/2fa/totp/confirm', { code: totpAt(setup.secret, currentStep()) })).json().user.totpEnabled, true);

    const phone = client();
    await phone('POST', '/auth/login', { email, password: PW });
    assert.deepEqual((await phone('POST', '/step-up/start')).json(), { method: 'totp', methods: ['totp', 'email'] });
    // The code just used for enrollment cannot be replayed.
    assert.equal((await phone('POST', '/step-up/verify', { code: totpAt(setup.secret, currentStep()) })).json().error.code, 'invalid_code');
    assert.equal((await phone('POST', '/step-up/verify', { code: totpAt(setup.secret, currentStep() + 1) })).statusCode, 200);
    assert.equal((await phone('GET', `/cards/${card.id}/sensitive`)).statusCode, 200);
  });
});

describe('step-up when email cannot be delivered', () => {
  /** Production-like: no dev outbox, so undelivered mail is unreadable. */
  async function prodLike() {
    const db = await testDb();
    app = await buildServer({
      apiKey: 'k'.repeat(16),
      logger: false,
      webApp: { cookieSecure: false, devTools: false },
      services: async () => (services = await buildServices(db, new ProviderRegistry([new MockAdapter()], 'mock'))),
    });
  }

  it('accepts the login password while no SMTP is configured, so an admin can save SMTP settings', async () => {
    await prodLike();
    const a = await admin();
    const smtp = { enabled: true, host: 'smtp.example.com', port: 465, secure: true, user: 'u', from: '' };
    assert.equal((await a.c('POST', '/admin/settings/smtp', smtp)).json().error.code, 'step_up_required');
    assert.deepEqual((await a.c('POST', '/step-up/start')).json(), { method: 'password', reason: 'mail_unavailable', methods: [] });
    assert.equal((await a.c('POST', '/step-up/verify', { password: 'wrong-pass1' })).json().error.code, 'invalid_password');
    assert.equal((await a.c('POST', '/step-up/verify', { password: PW })).statusCode, 200);
    assert.equal((await a.c('POST', '/admin/settings/smtp', smtp)).statusCode, 200);
  });

  it('falls back to the password after a failed send, and refuses it while email works', async () => {
    await prodLike();
    const a = await admin();
    await services.settings.set('smtp', { enabled: true, host: '127.0.0.1', port: 1, secure: false, user: '', from: '' }, null);
    // SMTP is configured: the password is not accepted before a send has failed.
    assert.equal((await a.c('POST', '/step-up/verify', { password: PW })).json().error.code, 'password_step_up_unavailable');
    assert.deepEqual((await a.c('POST', '/step-up/start')).json(), { method: 'password', reason: 'mail_failed', methods: ['email'] });
    assert.equal((await a.c('POST', '/step-up/verify', { password: PW })).statusCode, 200);
  });

  it('never offers the password to users with an authenticator', async () => {
    await prodLike();
    const u = await register(false);
    await services.db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run('x', u.id);
    assert.deepEqual((await u.c('POST', '/step-up/start')).json(), { method: 'totp', methods: ['totp'] });
    assert.equal((await u.c('POST', '/step-up/verify', { password: PW })).json().error.code, 'password_step_up_unavailable');
  });
});

describe('rate limits', () => {
  it('throttles repeated failed logins', async () => {
    const { email } = await register();
    const c = client();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await c('POST', '/auth/login', { email, password: 'wrong-pass1' })).statusCode;
    assert.equal(last, 429);
  });
});

describe('admin console', () => {
  it('is only reachable by admins', async () => {
    assert.equal((await client()('GET', '/admin/overview')).statusCode, 401);
    const { c } = await register();
    assert.equal((await c('GET', '/admin/overview')).statusCode, 403);
    const a = await admin();
    assert.equal((await a.c('GET', '/admin/overview')).json().users, 2);
  });

  it('prices products and fees; users pay issue, deposit and FX fees', async () => {
    const a = await admin();
    const product = { name: 'Visa 485932', bin: '485932', provider: 'mock', enabled: true, sortOrder: 1 };
    assert.equal((await a.c('POST', '/admin/products', product)).json().error.code, 'step_up_required');
    await stepUp(a.c, a.email);
    const p = (await a.c('POST', '/admin/products', product)).json();
    assert.equal(p.bin, '485932');

    const rule = async (r: object) => {
      const res = await a.c('POST', '/admin/fee-rules', r);
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    };
    await rule({ kind: 'ISSUE', productId: p.id, currency: 'USD', fixedAmount: 500 });
    await rule({ kind: 'DEPOSIT', currency: 'USD', rateBps: 100 });
    await rule({ kind: 'FX', rateBps: 200 });
    await rule({ kind: 'FX', currency: 'EUR', rateBps: 150 });

    const u = await register();
    // Per-user override: this user pays a lower deposit rate.
    await rule({ kind: 'DEPOSIT', currency: 'USD', userId: u.id, rateBps: 50 });

    const pricing = (await u.c('GET', '/pricing?currency=USD')).json();
    assert.equal(pricing.products[0].issueFee, 500);
    assert.deepEqual(pricing.deposit, { rateBps: 50, fixedAmount: 0 });
    assert.deepEqual(pricing.fx, { defaultBps: 200, byCurrency: { EUR: 150 } });

    const dep = (await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 100_000 })).json();
    assert.deepEqual([dep.fee, dep.credited, dep.available], [500, 99_500, 99_500]);

    const card = (await u.c('POST', '/cards', { currency: 'USD', fundingMode: 'WALLET', productId: p.id, perTransactionLimit: 50_000 })).json();
    assert.deepEqual([card.productId, card.issueFee], [p.id, 500]);

    const pay = async (amount: number, merchantCurrency: string, outcome = 'clear') =>
      (await u.c('POST', `/dev/cards/${card.id}/simulate`, { amount, merchantName: 'Shop', mcc: '5411', merchantCurrency, outcome })).json();

    const eur = await pay(10_000, 'EUR');
    assert.deepEqual([eur.transaction.merchantCurrency, eur.transaction.feeAmount, eur.transaction.status], ['EUR', 150, 'CLEARED']);
    assert.equal((await pay(1_000, 'JPY')).transaction.feeAmount, 20);
    assert.equal((await pay(1_000, 'USD')).transaction.feeAmount, 0);
    // Pending: the FX fee is held together with the amount, then released on reversal.
    await pay(2_000, 'EUR', 'pending');
    let bal = (await u.c('GET', '/me')).json().balances[0];
    assert.deepEqual([bal.available, bal.held], [99_500 - 500 - 10_150 - 1_020 - 1_000 - 2_030, 2_030]);
    await pay(2_000, 'EUR', 'reverse');
    bal = (await u.c('GET', '/me')).json().balances[0];
    assert.equal(bal.held, 2_030);

    const ov = (await a.c('GET', '/admin/overview')).json();
    const rev = Object.fromEntries(ov.feeRevenue.map((r: { kind: string; amount: number }) => [r.kind, r.amount]));
    assert.deepEqual(rev, { deposit: 500, fx: 170, issue: 500 });

    const audit = (await a.c('GET', '/admin/audit')).json();
    assert.ok(audit.items.some((e: { action: string }) => e.action === 'fee_rule.upsert'));
  });

  it('refunds the issue fee when issuing fails', async () => {
    const a = await admin();
    await stepUp(a.c, a.email);
    await a.c('POST', '/admin/fee-rules', { kind: 'ISSUE', currency: 'USD', fixedAmount: 300 });
    const u = await register();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 1_000 });
    const failing = services.providers.get('mock') as MockAdapter;
    const orig = failing.createCard.bind(failing);
    failing.createCard = async () => { throw new ProviderError({ provider: 'mock', message: 'BIN not enabled', retryable: false }); };
    assert.equal((await u.c('POST', '/cards', { currency: 'USD', amount: 200 })).json().error.code, 'upstream_rejected');
    failing.createCard = orig;
    assert.equal((await u.c('GET', '/me')).json().balances[0].available, 1_000);
  });

  it('disables users, adjusts balances with step-up, and hides email secrets', async () => {
    const a = await admin();
    const u = await register();

    assert.equal((await a.c('POST', `/admin/users/${u.id}/adjust`, { currency: 'USD', amount: 2_500, reason: 'goodwill' })).json().error.code, 'step_up_required');
    await stepUp(a.c, a.email);
    assert.equal((await a.c('POST', `/admin/users/${u.id}/adjust`, { currency: 'USD', amount: 2_500, reason: 'goodwill' })).json().available, 2_500);
    assert.equal((await a.c('POST', `/admin/users/${u.id}/adjust`, { currency: 'USD', amount: -9_999, reason: 'oops' })).json().error.code, 'insufficient_funds');

    const detail = (await a.c('GET', `/admin/users/${u.id}`)).json();
    assert.equal(detail.ledger[0].type, 'ADJUSTMENT');

    const mails = (await a.c('GET', `/admin/emails?to=${encodeURIComponent(a.email)}`)).json().items;
    assert.ok(mails.every((m: { bodyText: unknown; subject: string }) => m.bodyText === null && !/[0-9]{6}/.test(m.subject)));

    assert.equal((await a.c('POST', `/admin/users/${a.id}/disable`, { reason: 'test' })).json().error.code, 'cannot_disable_self');
    assert.equal((await a.c('POST', `/admin/users/${u.id}/disable`, { reason: 'fraud check' })).statusCode, 200);
    assert.equal((await u.c('GET', '/me')).statusCode, 401);
    assert.equal((await client()('POST', '/auth/login', { email: u.email, password: PW })).json().error.code, 'account_disabled');
    await a.c('POST', `/admin/users/${u.id}/enable`);
    assert.equal((await client()('POST', '/auth/login', { email: u.email, password: PW })).statusCode, 200);
  });
});
