import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AirwallexAdapter } from '../src/providers/airwallex/adapter.ts';
import { toCreateCardBody, fromRemainingLimits } from '../src/providers/airwallex/mapper.ts';
import { signAirwallexWebhook } from '../src/providers/airwallex/webhook.ts';
import { ProviderError, WebhookVerificationError } from '../src/providers/types.ts';

const SECRET = 'whsec_test';

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const { status, body } = handler(url, init);
    return new Response(body === undefined ? '' : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { impl, calls };
}

function adapter(fetchImpl: typeof fetch) {
  return new AirwallexAdapter({
    baseUrl: 'https://api.sandbox.airwallex.com/',
    clientId: 'cid',
    apiKey: 'key',
    apiVersion: '2026-08-21',
    onBehalfOf: 'acct_123',
    webhookSecret: SECRET,
    fetchImpl,
  });
}

describe('Airwallex mapper', () => {
  it('builds a create-card body with major-unit limits and request_id', () => {
    const body = toCreateCardBody(
      {
        idempotencyKey: 'key-1',
        providerCardholderId: 'ch_1',
        formFactor: 'VIRTUAL',
        personalized: true,
        createdBy: 'Ops Bot',
        controls: {
          currency: 'USD',
          singleUse: true,
          limits: [
            { interval: 'ALL_TIME', amount: 12345 },
            { interval: 'PER_TRANSACTION', amount: 500 },
          ],
          allowedMerchantCategories: ['5734'],
        },
      },
      'COMMERCIAL',
    );
    assert.equal(body.request_id, 'key-1');
    assert.deepEqual(body.program, { purpose: 'COMMERCIAL' });
    assert.equal(body.authorization_controls.allowed_transaction_count, 'SINGLE');
    assert.deepEqual(body.authorization_controls.transaction_limits.limits, [
      { interval: 'ALL_TIME', amount: 123.45 },
      { interval: 'PER_TRANSACTION', amount: 5 },
    ]);
  });

  it('handles zero-decimal currencies', () => {
    const r = fromRemainingLimits({ currency: 'JPY', limits: [{ interval: 'ALL_TIME', amount: 1000, remaining: 250 }] });
    assert.deepEqual(r.limits[0], { interval: 'ALL_TIME', amount: 1000, remaining: 250 });
  });
});

describe('Airwallex client', () => {
  it('logs in once, sends version/on-behalf-of headers, maps card', async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url.endsWith('/authentication/login')) return { status: 201, body: { token: 'tok', expires_at: new Date(Date.now() + 30 * 60_000).toISOString() } };
      return { status: 200, body: { card_id: 'c_1', card_status: 'ACTIVE', card_number: '400000******1234', brand: 'VISA' } };
    });
    const a = adapter(impl);
    const [c1, c2] = await Promise.all([a.getCard('c_1'), a.getCard('c_1')]);
    assert.equal(c1.status, 'ACTIVE');
    assert.equal(c2.maskedPan, '400000******1234');
    assert.equal(calls.filter((c) => c.url.endsWith('/login')).length, 1, 'single-flight login');
    const h = calls.at(-1)!.init.headers as Record<string, string>;
    assert.equal(h.Authorization, 'Bearer tok');
    assert.equal(h['x-api-version'], '2026-08-21');
    assert.equal(h['x-on-behalf-of'], 'acct_123');
    assert.equal(calls.at(-1)!.url, 'https://api.sandbox.airwallex.com/api/v1/issuing/cards/c_1');
  });

  it('marks 4xx as non-retryable and 5xx as retryable', async () => {
    let status = 400;
    const { impl } = fakeFetch((url) =>
      url.endsWith('/login') ? { status: 201, body: { token: 't' } } : { status, body: { code: 'invalid_argument', message: 'bad' } },
    );
    const a = adapter(impl);
    await assert.rejects(a.getCard('x'), (e: unknown) => e instanceof ProviderError && !e.retryable && e.code === 'invalid_argument');
    status = 503;
    await assert.rejects(a.getCard('x'), (e: unknown) => e instanceof ProviderError && e.retryable);
  });
});

describe('Airwallex webhooks', () => {
  const a = adapter((async () => new Response('{}')) as typeof fetch);
  const body = JSON.stringify({ id: 'evt_1', name: 'issuing.card.closed', data: { object: { card_id: 'c_9', card_status: 'CLOSED' } } });

  it('accepts a valid signature and normalizes the event', () => {
    const ts = String(Date.now());
    const ev = a.parseWebhook({ rawBody: body, headers: { 'x-timestamp': ts, 'x-signature': signAirwallexWebhook(SECRET, ts, body) } });
    assert.deepEqual({ ...ev, raw: undefined }, { kind: 'card.status', eventId: 'evt_1', providerCardId: 'c_9', status: 'CLOSED', raw: undefined });
  });

  it('rejects a bad signature and a stale timestamp', () => {
    const ts = String(Date.now());
    assert.throws(() => a.parseWebhook({ rawBody: body, headers: { 'x-timestamp': ts, 'x-signature': 'ab'.repeat(32) } }), WebhookVerificationError);
    const old = String(Date.now() - 60 * 60_000);
    assert.throws(
      () => a.parseWebhook({ rawBody: body, headers: { 'x-timestamp': old, 'x-signature': signAirwallexWebhook(SECRET, old, body) } }),
      /tolerance/,
    );
  });

  it('maps cardholder events from the event name', () => {
    const b = JSON.stringify({ id: 'evt_2', name: 'issuing.cardholder.ready', data: { cardholder_id: 'ch_1' } });
    const ts = String(Date.now());
    const ev = a.parseWebhook({ rawBody: b, headers: { 'x-timestamp': ts, 'x-signature': signAirwallexWebhook(SECRET, ts, b) } });
    assert.equal(ev.kind, 'cardholder.status');
    assert.equal(ev.kind === 'cardholder.status' && ev.status, 'READY');
  });
});
