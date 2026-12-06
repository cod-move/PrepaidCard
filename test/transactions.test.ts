// WALLET-funded cards: real-time authorization + event-driven ledger, over HTTP with the mock provider.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices } from '../src/app.ts';
import { openDatabase } from '../src/db/database.ts';
import type { TransactionEvent } from '../src/domain/types.ts';
import { buildServer } from '../src/http/server.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';

const API_KEY = 'test-api-key';
let app: FastifyInstance;
let mock: MockAdapter;

const api = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { 'x-api-key': API_KEY } });

async function authorize(providerCardId: string, amount: number, opts: { requestId?: string; txId?: string; mcc?: string } = {}) {
  const requestId = opts.requestId ?? `evt-${randomUUID()}`;
  const res = await app.inject({
    method: 'POST',
    url: '/remote-auth/mock',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({
      requestId, providerCardId, providerTransactionId: opts.txId ?? `tx-${requestId}`, amount, currency: 'USD',
      merchant: { name: 'Coffee', categoryCode: opts.mcc ?? '5814', country: 'US' },
    }),
  });
  assert.equal(res.statusCode, 200, res.body);
  return { requestId, ...(res.json() as { approved: boolean; reason: string }) };
}

function event(card: string, txId: string, subtype: string, amount: number, extra: Partial<TransactionEvent> = {}): TransactionEvent {
  const type = subtype.includes('CLEARING') ? 'CLEARING' : subtype.includes('REVERSAL') || subtype.startsWith('EXPIRED') ? 'REVERSAL_AUTH' : 'AUTHORIZATION';
  return {
    providerEventId: `evt-${randomUUID()}`, providerCardId: card, providerTransactionId: txId, type, subtype,
    result: 'APPROVED', amount, currency: 'USD', occurredAt: new Date().toISOString(), ...extra,
  };
}

async function webhook(ev: TransactionEvent, id = `wh-${randomUUID()}`) {
  const res = await app.inject({
    method: 'POST', url: '/webhooks/mock', headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ id, type: 'card.transaction_event', event: ev }),
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().outcome as string;
}

const balance = async (userId: string) => (await api('GET', `/v1/users/${userId}/balances`)).json().balances[0];

async function setup(opts: { deposit?: number; fundingMode?: 'WALLET' | 'PREFUNDED'; perTx?: number; amount?: number; mcc?: string[] } = {}) {
  const user = (await api('POST', '/v1/users', { email: `${randomUUID()}@example.com` })).json();
  await api('POST', `/v1/users/${user.id}/deposits`, { currency: 'USD', amount: opts.deposit ?? 10_000, reference: randomUUID() });
  const ch = (
    await api('POST', `/v1/users/${user.id}/cardholders`, {
      email: 'a@example.com', name: { firstName: 'Ann', lastName: 'Lee' }, dateOfBirth: '1990-01-01',
      address: { line1: '1 St', city: 'NYC', postcode: '10001', country: 'US' }, screeningConsent: true,
    })
  ).json();
  const res = await api('POST', `/v1/users/${user.id}/cards`, {
    cardholderId: ch.id, idempotencyKey: randomUUID(), currency: 'USD', createdBy: 'Test',
    fundingMode: opts.fundingMode ?? 'WALLET', perTransactionLimit: opts.perTx ?? 5_000, amount: opts.amount,
    allowedMerchantCategories: opts.mcc,
  });
  assert.equal(res.statusCode, 201, res.body);
  return { user, card: res.json() };
}

beforeEach(() => {
  mock = new MockAdapter();
  const db = openDatabase(':memory:');
  app = buildServer({ apiKey: API_KEY, logger: false, services: () => buildServices(db, new ProviderRegistry([mock], 'mock')) });
});

describe('WALLET card issuing', () => {
  it('reserves nothing and sends only a per-transaction limit upstream', async () => {
    const { user, card } = await setup();
    assert.equal(card.fundingMode, 'WALLET');
    assert.equal(card.allocatedAmount, 0);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 10_000, reserved: 0, held: 0 });
    assert.deepEqual(mock.cards.get(card.providerCardId)!.input.controls.limits, [{ interval: 'PER_TRANSACTION', amount: 5_000 }]);
  });

  it('requires a per-transaction limit and rejects top-ups', async () => {
    const { user, card } = await setup();
    const bad = await api('POST', `/v1/users/${user.id}/cards`, {
      cardholderId: card.cardholderId, idempotencyKey: randomUUID(), currency: 'USD', createdBy: 'T', fundingMode: 'WALLET',
    });
    assert.equal(bad.statusCode, 400);
    assert.equal((await api('POST', `/v1/cards/${card.id}/top-up`, { amount: 100 })).statusCode, 409);
  });
});

describe('real-time authorization', () => {
  it('holds on approve, declines on insufficient funds, and is idempotent per request', async () => {
    const { user, card } = await setup();
    const a1 = await authorize(card.providerCardId, 3_000);
    assert.deepEqual([a1.approved, a1.reason], [true, 'approved']);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 7_000, reserved: 0, held: 3_000 });

    const again = await authorize(card.providerCardId, 3_000, { requestId: a1.requestId });
    assert.equal(again.approved, true);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 7_000, reserved: 0, held: 3_000 }, 'no double hold');

    assert.equal((await authorize(card.providerCardId, 4_500)).approved, true);
    const short = await authorize(card.providerCardId, 3_000);
    assert.deepEqual([short.approved, short.reason], [false, 'insufficient_funds']);
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 2_500, reserved: 0, held: 7_500 });
  });

  it('enforces platform controls and card state', async () => {
    const { card } = await setup({ mcc: ['5814'] });
    assert.equal((await authorize(card.providerCardId, 6_000)).reason, 'per_transaction_limit_exceeded');
    assert.equal((await authorize(card.providerCardId, 100, { mcc: '7995' })).reason, 'merchant_category_not_allowed');
    await api('POST', `/v1/cards/${card.id}/freeze`);
    assert.equal((await authorize(card.providerCardId, 100)).reason, 'card_not_active');
    assert.equal((await authorize('unknown-card', 100)).reason, 'card_not_found');
  });

  it('rejects unauthenticated requests with 401 when a secret is configured', async () => {
    mock = new MockAdapter({ webhookSecret: 's3cret' });
    const db = openDatabase(':memory:');
    app = buildServer({ apiKey: API_KEY, logger: false, services: () => buildServices(db, new ProviderRegistry([mock], 'mock')) });
    const res = await app.inject({ method: 'POST', url: '/remote-auth/mock', payload: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().approved, false);
  });

  it('approves PREFUNDED cards without touching the wallet (upstream limit enforces the amount)', async () => {
    const { user, card } = await setup({ fundingMode: 'PREFUNDED', amount: 4_000, perTx: 4_000 });
    const before = await balance(user.id);
    assert.equal((await authorize(card.providerCardId, 1_000)).approved, true);
    assert.deepEqual(await balance(user.id), before);
  });
});

describe('transaction events', () => {
  it('clearing consumes the hold (and debits any excess), reversal releases, refund credits', async () => {
    const { user, card } = await setup();
    const p = card.providerCardId;
    const a1 = await authorize(p, 3_000, { txId: 'tx-1' });
    const a2 = await authorize(p, 4_500, { txId: 'tx-2' });

    // Auth events echo the ids we already decided on: no extra hold.
    assert.equal(await webhook(event(p, 'tx-1', 'AUTHORIZATION', 3_000, { providerEventId: a1.requestId })), 'processed');
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 2_500, reserved: 0, held: 7_500 });

    // Clearing with a tip: 3,200 against a 3,000 hold.
    await webhook(event(p, 'tx-1', 'CLEARING', 3_200));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 2_300, reserved: 0, held: 4_500 });

    await webhook(event(p, 'tx-2', 'REVERSAL', 4_500));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 6_800, reserved: 0, held: 0 });

    await webhook(event(p, 'tx-1', 'CLEARING', 1_000, { category: 'MERCHANT_CREDIT' }));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 7_800, reserved: 0, held: 0 });

    const txs = (await api('GET', `/v1/cards/${card.id}/transactions`)).json().items as Array<Record<string, unknown>>;
    const t1 = txs.find((t) => t.providerTransactionId === 'tx-1')!;
    const t2 = txs.find((t) => t.providerTransactionId === 'tx-2')!;
    assert.deepEqual([t1.capturedAmount, t1.refundedAmount, t1.heldAmount], [3_200, 1_000, 0]);
    assert.deepEqual([t2.status, t2.heldAmount], ['REVERSED', 0]);
    void a2;
  });

  it('a network decline after our approval releases the hold', async () => {
    const { user, card } = await setup();
    const a = await authorize(card.providerCardId, 2_000, { txId: 'tx-d' });
    await webhook(event(card.providerCardId, 'tx-d', 'AUTHORIZATION', 2_000, { providerEventId: a.requestId, result: 'DECLINED' }));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 10_000, reserved: 0, held: 0 });
    const tx = (await api('GET', `/v1/cards/${card.id}/transactions`)).json().items[0];
    assert.equal(tx.status, 'DECLINED');
  });

  it('expiry releases whatever is still held', async () => {
    const { user, card } = await setup();
    await authorize(card.providerCardId, 2_500, { txId: 'tx-e' });
    await webhook(event(card.providerCardId, 'tx-e', 'EXPIRED_AUTHORIZATION', 0));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 10_000, reserved: 0, held: 0 });
  });

  it('an approval we never saw is held anyway and can overdraw — flagged for review', async () => {
    const { user, card } = await setup({ deposit: 1_000 });
    await webhook(event(card.providerCardId, 'tx-f', 'AUTHORIZATION', 1_500));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: -500, reserved: 0, held: 1_500 });
    const review = (await api('GET', '/v1/transactions/review')).json().items;
    assert.equal(review.length, 1);
    assert.match(review[0].reviewNote, /overdraft/);
  });

  it('events are applied once whether they arrive by webhook redelivery or by polling sync', async () => {
    const { user, card } = await setup();
    const p = card.providerCardId;
    const auth = await authorize(p, 1_000, { txId: 'tx-s' });
    const evs = [
      event(p, 'tx-s', 'AUTHORIZATION', 1_000, { providerEventId: auth.requestId }),
      event(p, 'tx-s', 'CLEARING', 1_000),
      event(p, 'tx-t', 'AUTHORIZATION', 700), // never reached remote auth
      event(p, 'tx-t', 'CLEARING', 700),
      event(p, 'tx-u', 'VERIFICATION', 0),
    ];
    await webhook(evs[1]!, 'wh-dup');
    assert.equal(await webhook(evs[1]!, 'wh-dup'), 'duplicate');
    mock.transactionEvents.push(...evs);

    const sync = (await api('POST', `/v1/cards/${card.id}/sync-transactions`, {})).json();
    assert.deepEqual(sync, { fetched: 5, applied: 4 }, 'paged through all events; the webhook-applied one is skipped');
    const again = (await api('POST', `/v1/cards/${card.id}/sync-transactions`, {})).json();
    assert.deepEqual(again, { fetched: 5, applied: 0 });
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 8_300, reserved: 0, held: 0 });
  });

  it('events billed in another currency are recorded but flagged, not booked', async () => {
    const { user, card } = await setup();
    await webhook(event(card.providerCardId, 'tx-x', 'CLEARING', 900, { currency: 'EUR' }));
    assert.deepEqual(await balance(user.id), { currency: 'USD', available: 10_000, reserved: 0, held: 0 });
    assert.equal((await api('GET', '/v1/transactions/review')).json().items.length, 1);
  });
});
