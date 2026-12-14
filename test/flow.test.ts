// End-to-end over HTTP with the mock provider and an in-memory database.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices } from '../src/app.ts';
import { testDb } from './db.ts';
import { buildServer } from '../src/http/server.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';

const API_KEY = 'test-api-key';

let app: FastifyInstance;
let mock: MockAdapter;

function call(method: 'GET' | 'POST', url: string, payload?: unknown) {
  return app.inject({ method, url, payload: payload as object, headers: { 'x-api-key': API_KEY } });
}

async function setupUser(depositAmount = 10_000) {
  const user = (await call('POST', '/v1/users', { email: `${randomUUID()}@example.com` })).json();
  if (depositAmount) await call('POST', `/v1/users/${user.id}/deposits`, { currency: 'USD', amount: depositAmount, reference: `dep-${randomUUID()}` });
  const ch = await call('POST', `/v1/users/${user.id}/cardholders`, {
    email: 'jane@example.com',
    name: { firstName: 'Jane', lastName: 'Doe' },
    dateOfBirth: '1990-01-01',
    address: { line1: '1 Main St', city: 'Melbourne', postcode: '3000', country: 'au' },
    screeningConsent: true,
  });
  assert.equal(ch.statusCode, 201, ch.body);
  return { user, cardholder: ch.json() };
}

const balance = async (userId: string) => (await call('GET', `/v1/users/${userId}/balances`)).json().balances[0];

beforeEach(async () => {
  mock = new MockAdapter();
  const db = await testDb();
  const registry = new ProviderRegistry([mock], 'mock');
  app = await buildServer({ apiKey: API_KEY, logger: false, services: () => buildServices(db, registry) });
});

describe('API auth', () => {
  it('rejects requests without the API key', async () => {
    const res = await app.inject({ method: 'GET', url: `/v1/users/${randomUUID()}` });
    assert.equal(res.statusCode, 401);
  });
});

describe('card lifecycle', () => {
  it('issues a card, reserving funds from the wallet', async () => {
    const { user, cardholder } = await setupUser();
    const res = await call('POST', `/v1/users/${user.id}/cards`, {
      cardholderId: cardholder.id,
      idempotencyKey: 'issue-0001',
      currency: 'usd',
      amount: 3_000,
      perTransactionLimit: 1_000,
      createdBy: 'Test',
    });
    assert.equal(res.statusCode, 201, res.body);
    const card = res.json();
    assert.equal(card.status, 'ACTIVE');
    assert.match(card.maskedPan, /\*{6}/);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 7_000, reserved: 3_000, held: 0 });

    // Same idempotency key returns the same card and does not reserve twice.
    const again = await call('POST', `/v1/users/${user.id}/cards`, {
      cardholderId: cardholder.id, idempotencyKey: 'issue-0001', currency: 'USD', amount: 3_000, createdBy: 'Test',
    });
    assert.equal(again.json().id, card.id);
    assert.equal(mock.cards.size, 1);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 7_000, reserved: 3_000, held: 0 });
  });

  it('refuses when the wallet is short', async () => {
    const { user, cardholder } = await setupUser(1_000);
    const res = await call('POST', `/v1/users/${user.id}/cards`, {
      cardholderId: cardholder.id, idempotencyKey: 'issue-0002', currency: 'USD', amount: 5_000, createdBy: 'Test',
    });
    assert.equal(res.statusCode, 402);
    assert.equal(mock.cards.size, 0);
  });

  it('resumes after an upstream timeout using the same key without double-issuing', async () => {
    const { user, cardholder } = await setupUser();
    const body = { cardholderId: cardholder.id, idempotencyKey: 'issue-0003', currency: 'USD', amount: 2_000, createdBy: 'Test' };
    mock.failNextCreateCard = 1;
    const first = await call('POST', `/v1/users/${user.id}/cards`, body);
    assert.equal(first.statusCode, 503);
    assert.equal((await balance(user.id)).reserved, 2_000, 'funds stay reserved while outcome unknown');

    const second = await call('POST', `/v1/users/${user.id}/cards`, body);
    assert.equal(second.statusCode, 201, second.body);
    assert.equal(second.json().status, 'ACTIVE');
    assert.equal(mock.cards.size, 1);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 8_000, reserved: 2_000, held: 0 });
  });

  it('blocks issuing until the cardholder is READY, then accepts the READY webhook', async () => {
    mock = new MockAdapter({ initialCardholderStatus: 'PENDING' });
    const db = await testDb();
    app = await buildServer({ apiKey: API_KEY, logger: false, services: () => buildServices(db, new ProviderRegistry([mock], 'mock')) });
    const { user, cardholder } = await setupUser();
    assert.equal(cardholder.status, 'PENDING');

    const blocked = await call('POST', `/v1/users/${user.id}/cards`, {
      cardholderId: cardholder.id, idempotencyKey: 'issue-0004', currency: 'USD', amount: 1_000, createdBy: 'Test',
    });
    assert.equal(blocked.statusCode, 409);

    mock.setCardholderStatus(cardholder.providerCardholderId, 'READY');
    const hook = { id: 'evt-1', type: 'cardholder.status', providerId: cardholder.providerCardholderId, status: 'READY' };
    const res = await app.inject({ method: 'POST', url: '/webhooks/mock', payload: JSON.stringify(hook), headers: { 'content-type': 'application/json' } });
    assert.equal(res.json().outcome, 'processed');
    const dup = await app.inject({ method: 'POST', url: '/webhooks/mock', payload: JSON.stringify(hook), headers: { 'content-type': 'application/json' } });
    assert.equal(dup.json().outcome, 'duplicate');
    assert.equal((await call('GET', `/v1/cardholders/${cardholder.id}`)).json().status, 'READY');
  });

  it('freezes, unfreezes, tops up and closes with refund of unspent funds', async () => {
    const { user, cardholder } = await setupUser();
    const card = (
      await call('POST', `/v1/users/${user.id}/cards`, {
        cardholderId: cardholder.id, idempotencyKey: 'issue-0005', currency: 'USD', amount: 4_000, createdBy: 'Test',
      })
    ).json();

    assert.equal((await call('POST', `/v1/cards/${card.id}/freeze`)).json().status, 'INACTIVE');
    assert.equal((await call('POST', `/v1/cards/${card.id}/unfreeze`)).json().status, 'ACTIVE');

    const topped = (await call('POST', `/v1/cards/${card.id}/top-up`, { amount: 1_000 })).json();
    assert.equal(topped.allocatedAmount, 5_000);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 5_000, reserved: 5_000, held: 0 });

    // Simulate 1,500 spent upstream before closing.
    mock.getRemainingLimits = async () => ({ currency: 'USD', limits: [{ interval: 'ALL_TIME', amount: 5_000, remaining: 3_500 }] });
    const closed = (await call('POST', `/v1/cards/${card.id}/close`)).json();
    assert.equal(closed.status, 'CLOSED');
    assert.ok(closed.settledAt);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 8_500, reserved: 0, held: 0 });

    // Closing twice / a late webhook must not refund again.
    await call('POST', `/v1/cards/${card.id}/close`);
    const late = { id: 'evt-late', type: 'card.status', providerId: card.providerCardId, status: 'ACTIVE' };
    await app.inject({ method: 'POST', url: '/webhooks/mock', payload: JSON.stringify(late), headers: { 'content-type': 'application/json' } });
    assert.equal((await call('GET', `/v1/cards/${card.id}`)).json().status, 'CLOSED');
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 8_500, reserved: 0, held: 0 });
  });

  it('serves sensitive details with no-store and never exposes PAN on the card resource', async () => {
    const { user, cardholder } = await setupUser();
    const card = (
      await call('POST', `/v1/users/${user.id}/cards`, {
        cardholderId: cardholder.id, idempotencyKey: 'issue-0006', currency: 'USD', amount: 1_000, createdBy: 'Test',
      })
    ).json();
    assert.equal(card.pan, undefined);
    const res = await call('GET', `/v1/cards/${card.id}/sensitive`);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.json().pan, /^\d{16}$/);
  });
});

describe('concurrent writes', () => {
  it('never spends the same balance twice when requests race', async () => {
    const { user, cardholder } = await setupUser(1_000);
    // Ten 300 cards at once against a 1,000 wallet: exactly three fit.
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => call('POST', `/v1/users/${user.id}/cards`, {
      cardholderId: cardholder.id, idempotencyKey: `race-key-${i}`, currency: 'USD', amount: 300, createdBy: 'Test',
    })));
    assert.equal(results.filter((r) => r.statusCode === 201).length, 3, results.map((r) => `${r.statusCode} ${r.body.slice(0, 160)}`).join('\n'));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 100, reserved: 900, held: 0 });
  });
});
