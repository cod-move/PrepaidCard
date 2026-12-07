// End-user web app API: sessions, isolation between users, CSRF guard, demo tools, static hosting.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices } from '../src/app.ts';
import { openDatabase } from '../src/db/database.ts';
import { buildServer } from '../src/http/server.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';

let app: FastifyInstance;

beforeEach(() => {
  const db = openDatabase(':memory:');
  app = buildServer({
    apiKey: 'k'.repeat(16),
    logger: false,
    webApp: { cookieSecure: false, devTools: true },
    services: () => buildServices(db, new ProviderRegistry([new MockAdapter()], 'mock')),
  });
});

/** Minimal browser: keeps the session cookie between calls. */
function client() {
  let cookie = '';
  return async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await app.inject({
      method, url: `/app/api${url}`,
      headers: { ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      payload: method === 'POST' ? JSON.stringify(payload ?? {}) : undefined,
    });
    const set = res.headers['set-cookie'];
    if (set) cookie = String(set).split(';')[0]!;
    return res;
  };
}

const kyc = {
  type: 'INDIVIDUAL', email: 'a@example.com', name: { firstName: 'San', lastName: 'Zhang' }, dateOfBirth: '1990-02-03',
  address: { line1: '1 Main St', city: 'NYC', postcode: '10001', country: 'US' }, screeningConsent: true,
};

async function signedUp() {
  const c = client();
  const res = await c('POST', '/auth/register', { email: `${randomUUID()}@example.com`, password: 'passw0rd!' });
  assert.equal(res.statusCode, 201, res.body);
  // Verify the email with the link from the (local) outbox.
  const mail = (await c('GET', '/dev/outbox')).json().items[0];
  const token = /token=([A-Za-z0-9_-]+)/.exec(mail.bodyText)![1];
  assert.equal((await c('POST', '/auth/verify-email', { token })).statusCode, 200);
  return c;
}

describe('web app auth', () => {
  it('registers, sets an HttpOnly session cookie, logs out and back in', async () => {
    const c = client();
    const email = `${randomUUID()}@example.com`;
    const reg = await c('POST', '/auth/register', { email, password: 'passw0rd!' });
    assert.match(String(reg.headers['set-cookie']), /vc_session=.+; Path=\/; HttpOnly; SameSite=Lax/);
    assert.equal((await c('GET', '/me')).json().user.email, email);

    await c('POST', '/auth/logout');
    assert.equal((await c('GET', '/me')).statusCode, 401);

    assert.equal((await c('POST', '/auth/login', { email, password: 'wrong-pass1' })).statusCode, 401);
    assert.equal((await c('POST', '/auth/login', { email: email.toUpperCase(), password: 'passw0rd!' })).statusCode, 200);
    assert.equal((await c('GET', '/me')).statusCode, 200);
  });

  it('rejects weak passwords and duplicate emails', async () => {
    const c = client();
    assert.equal((await c('POST', '/auth/register', { email: 'x@example.com', password: 'short' })).json().error.code, 'weak_password');
    await c('POST', '/auth/register', { email: 'dup@example.com', password: 'passw0rd!' });
    assert.equal((await client()('POST', '/auth/register', { email: 'dup@example.com', password: 'passw0rd!' })).json().error.code, 'email_taken');
  });

  it('requires JSON for state-changing requests (CSRF guard)', async () => {
    const res = await app.inject({ method: 'POST', url: '/app/api/auth/login', payload: 'email=a&password=b', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(res.statusCode, 415);
  });
});

describe('web app card flow', () => {
  it('deposit → issue → simulate payment → close with refund', async () => {
    const c = await signedUp();
    assert.equal((await c('POST', '/cards', { currency: 'USD', amount: 1000 })).json().error.code, 'insufficient_funds');

    await c('POST', '/dev/deposit', { currency: 'USD', amount: 50_000 });

    const card = (await c('POST', '/cards', { currency: 'USD', amount: 20_000, nickname: 'Ads' })).json();
    assert.equal(card.status, 'ACTIVE');

    const ok = (await c('POST', `/dev/cards/${card.id}/simulate`, { amount: 1_250, merchantName: 'Starbucks', mcc: '5814', outcome: 'clear' })).json();
    assert.equal(ok.decision.approved, true);
    assert.equal(ok.transaction.status, 'CLEARED');
    const over = (await c('POST', `/dev/cards/${card.id}/simulate`, { amount: 99_000, merchantName: 'X', mcc: '5411' })).json();
    assert.deepEqual(over.decision, { approved: false, reason: 'card_limit_exceeded' });

    const limits = (await c('GET', `/cards/${card.id}/limits`)).json();
    assert.equal(limits.limits.find((l: { interval: string }) => l.interval === 'ALL_TIME').remaining, 18_750);

    await c('POST', `/cards/${card.id}/close`);
    const me = (await c('GET', '/me')).json();
    assert.deepEqual(me.balances[0], { currency: 'USD', available: 48_750, reserved: 0, held: 0 });
    assert.equal((await c('GET', '/transactions')).json().items[0].card.nickname, 'Ads');
  });

  it('WALLET cards decline when the wallet runs dry', async () => {
    const c = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 1_000 });
    const card = (await c('POST', '/cards', { currency: 'USD', fundingMode: 'WALLET', perTransactionLimit: 5_000 })).json();
    const a = (await c('POST', `/dev/cards/${card.id}/simulate`, { amount: 800, merchantName: 'GitHub', mcc: '5734', outcome: 'pending' })).json();
    assert.equal(a.decision.approved, true);
    const b = (await c('POST', `/dev/cards/${card.id}/simulate`, { amount: 800, merchantName: 'GitHub', mcc: '5734' })).json();
    assert.deepEqual(b.decision, { approved: false, reason: 'insufficient_funds' });
    assert.equal(b.transaction.status, 'DECLINED');
  });

  it("users cannot see or act on each other's cards", async () => {
    const alice = await signedUp();
    await alice('POST', '/dev/deposit', { currency: 'USD', amount: 5_000 });
    const card = (await alice('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();

    const mallory = await signedUp();
    for (const [m, u] of [['GET', `/cards/${card.id}`], ['GET', `/cards/${card.id}/sensitive`], ['POST', `/cards/${card.id}/freeze`], ['POST', `/dev/cards/${card.id}/simulate`]] as const) {
      assert.equal((await mallory(m, u, { amount: 1, merchantName: 'x', mcc: '5411' })).statusCode, 404, `${m} ${u}`);
    }
    assert.deepEqual((await mallory('GET', '/cards')).json().items, []);
  });
});

describe('static web app', () => {
  it('serves the SPA with a strict CSP', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /<div id="app"/);
    assert.match(String(res.headers['content-security-policy']), /script-src 'self'/);
    assert.equal((await app.inject({ method: 'GET', url: '/assets/app.js' })).statusCode, 200);
  });

  it('serves scripts under a content-hash path so releases bypass stale caches', async () => {
    for (const [page, script] of [['/', 'assets/app.js'], ['/admin/', 'admin/admin.js']] as const) {
      const res = await app.inject({ method: 'GET', url: page });
      assert.equal(res.headers['cache-control'], 'no-cache');
      const v = new RegExp(`src="/v/([0-9a-f]{12})/${script}"`).exec(res.body)?.[1];
      assert.ok(v, `${page} references a versioned ${script}`);
      assert.match(res.body, new RegExp(`href="/v/${v}/assets/app.css"`));
      const js = await app.inject({ method: 'GET', url: `/v/${v}/${script}` });
      assert.equal(js.statusCode, 200);
      assert.match(String(js.headers['cache-control']), /immutable/);
      // Relative module imports resolve under the same prefix.
      assert.equal((await app.inject({ method: 'GET', url: `/v/${v}/assets/lib.js` })).statusCode, 200);
      // An outdated version still loads, but is not cached.
      assert.equal((await app.inject({ method: 'GET', url: `/v/000000000000/${script}` })).headers['cache-control'], 'no-cache');
    }
    assert.equal((await app.inject({ method: 'GET', url: '/assets/app.js' })).headers['cache-control'], 'no-cache');
    for (const bad of ['/v/abc/../src/app.ts', '/v/abc/assets/../../package.json', '/v/abc/index.html', '/v/abc/admin/index.html']) {
      assert.equal((await app.inject({ method: 'GET', url: bad })).statusCode, 404, bad);
    }
    assert.equal((await app.inject({ method: 'GET', url: '/admin' })).headers.location, '/admin/');
  });
});
