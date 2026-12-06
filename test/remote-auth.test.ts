import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AirwallexAdapter } from '../src/providers/airwallex/adapter.ts';
import { AirwallexRemoteAuth, normalizeDate, signRemoteAuthNonce } from '../src/providers/airwallex/remoteAuth.ts';
import { signAirwallexWebhook } from '../src/providers/airwallex/webhook.ts';
import { WebhookVerificationError } from '../src/providers/types.ts';

const SECRET = 'remote-auth-secret';
const NOW = 1_750_000_000_000;

const v2Body = {
  version: 2,
  account_id: 'acct_1',
  card_id: 'card_1',
  card_transaction_event_id: 'evt_1',
  card_transaction_id: 'ctx_1',
  card_transaction_lifecycle_id: 'lc_1',
  transaction_type: 'AUTHORIZATION',
  transaction_category: 'PURCHASE',
  transaction_date: '2025-07-15T01:48:27.787+0000',
  transaction_amount: 11.11,
  transaction_currency: 'AUD',
  merchant: { id: 'm1', name: 'CARD_TX_GENERATOR  REMOTE', city: 'AUTH  TEST', country: 'AUS', category_code: '7531' },
  billing_order: [
    { currency: 'AUD', amount: 11.11 },
    { currency: 'USD', amount: 7.99 },
  ],
};

function signed(body: unknown, nonce = `${NOW}.oIS519+CsXhPOM8X`) {
  return { rawBody: JSON.stringify(body), headers: { 'x-nonce': nonce, 'x-signature': signRemoteAuthNonce(SECRET, nonce) } };
}

describe('Airwallex remote auth', () => {
  const ra = new AirwallexRemoteAuth({ sharedSecret: SECRET, now: () => NOW });

  it('signature is base64(HMAC-SHA256(secret, x-nonce))', () => {
    const sig = signRemoteAuthNonce(SECRET, 'abc');
    assert.match(sig, /^[A-Za-z0-9+/]{43}=$/);
  });

  it('parses a v2 request into minor units per billing currency and echoes card_transaction_event_id', () => {
    const req = ra.parseRequest(signed(v2Body));
    assert.equal(req.requestId, 'evt_1');
    assert.equal(req.providerCardId, 'card_1');
    assert.equal(req.providerTransactionId, 'ctx_1');
    assert.deepEqual(req.amounts, [
      { currency: 'AUD', amount: 1111 },
      { currency: 'USD', amount: 799 },
    ]);
    assert.equal(req.merchant?.categoryCode, '7531');
    assert.equal(req.occurredAt, '2025-07-15T01:48:27.787Z');
    assert.deepEqual(ra.formatResponse(req, { approved: true, reason: 'approved' }), {
      card_transaction_event_id: 'evt_1',
      response_status: 'AUTHORIZED',
      status_reason: 'approved',
    });
  });

  it('echoes transaction_id for v1 payloads', () => {
    const { card_transaction_event_id: _a, card_transaction_id: _b, card_transaction_lifecycle_id: _c, ...rest } = v2Body;
    const req = ra.parseRequest(signed({ ...rest, version: 1, transaction_id: 'tx_v1' }));
    assert.deepEqual(ra.formatResponse(req, { approved: false, reason: 'insufficient_funds' }), {
      transaction_id: 'tx_v1',
      response_status: 'DECLINED',
      status_reason: 'insufficient_funds',
    });
  });

  it('rejects a wrong signature and a stale nonce', () => {
    const bad = signed(v2Body);
    bad.headers['x-signature'] = signRemoteAuthNonce('other-secret', bad.headers['x-nonce']);
    assert.throws(() => ra.parseRequest(bad), WebhookVerificationError);
    assert.throws(() => ra.parseRequest(signed(v2Body, `${NOW - 10 * 60_000}.zzz`)), /tolerance/);
  });

  it('normalizes Airwallex +0000 offsets', () => {
    assert.equal(normalizeDate('2025-07-15T01:48:27.787+0000'), '2025-07-15T01:48:27.787Z');
    assert.equal(normalizeDate('garbage'), undefined);
  });
});

describe('Airwallex transaction event webhooks', () => {
  const a = new AirwallexAdapter({
    baseUrl: 'https://x', clientId: 'c', apiKey: 'k', webhookSecret: 'wh', fetchImpl: (async () => new Response('{}')) as typeof fetch,
  });
  const deliver = (body: unknown) => {
    const raw = JSON.stringify(body);
    const ts = String(Date.now());
    return a.parseWebhook({ rawBody: raw, headers: { 'x-timestamp': ts, 'x-signature': signAirwallexWebhook('wh', ts, raw) } });
  };

  it('maps issuing.card_transaction_event.success into a normalized event', () => {
    const ev = deliver({
      id: 'wh_1',
      name: 'issuing.card_transaction_event.success',
      data: {
        object: {
          id: 'evt_9', type: 'CLEARING', subtype: 'PARTIAL_CLEARING', process_result: 'APPROVED',
          card_id: 'card_1', card_transaction_id: 'ctx_1', lifecycle_id: 'lc_1',
          billing_amount: -12.5, billing_currency: 'usd', transaction_amount: 20, transaction_currency: 'AUD',
          transaction_category: 'PURCHASE', transacted_at: '2026-01-01T00:00:00Z', merchant: { name: 'Shop', category_code: '5411' },
        },
      },
    });
    assert.equal(ev.kind, 'card.transaction_event');
    if (ev.kind !== 'card.transaction_event') return;
    assert.equal(ev.event.providerEventId, 'evt_9');
    assert.equal(ev.event.subtype, 'PARTIAL_CLEARING');
    assert.equal(ev.event.amount, 1250, 'absolute value in minor units');
    assert.equal(ev.event.currency, 'USD');
  });

  it('forces DECLINED for .failed deliveries', () => {
    const ev = deliver({
      id: 'wh_2',
      name: 'issuing.card_transaction_event.failed',
      data: { id: 'evt_10', type: 'AUTHORIZATION', subtype: 'AUTHORIZATION', card_id: 'c', card_transaction_id: 't', billing_amount: 1, billing_currency: 'USD' },
    });
    assert.equal(ev.kind === 'card.transaction_event' && ev.event.result, 'DECLINED');
  });
});
