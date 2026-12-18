import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AirwallexAdapter } from '../src/providers/airwallex/adapter.ts';
import { filesHostOf } from '../src/providers/airwallex/client.ts';
import { fromCard, toCreateCardBody, toCreateCardholderBody, toUpdateCardholderBody, fromRemainingLimits } from '../src/providers/airwallex/mapper.ts';
import { stateCode } from '../src/domain/regions.ts';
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

describe('Airwallex ID document upload', () => {
  it('derives the File Service host from the API host', () => {
    assert.equal(filesHostOf('https://api.sandbox.airwallex.com/'), 'https://files.sandbox.airwallex.com');
    assert.equal(filesHostOf('https://api.airwallex.com'), 'https://files.airwallex.com');
    assert.equal(filesHostOf('http://localhost:9999/x'), 'http://localhost:9999');
  });

  it('uploads an image as multipart to the File Service and returns its file_id', async () => {
    const { impl, calls } = fakeFetch((url) => url.includes('/authentication/login')
      ? { status: 201, body: { token: 'tok', expires_at: new Date(Date.now() + 1_800_000).toISOString() } }
      : { status: 201, body: { file_id: 'file_abc', filename: 'id-front.jpg', size: 4, object_type: 'file' } });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const id = await adapter(impl).uploadIdentityDocument({ side: 'FRONT', mime: 'image/jpeg', data: jpeg });
    assert.equal(id, 'file_abc');
    const up = calls.find((c) => c.url.includes('/files/upload'))!;
    assert.equal(up.url, 'https://files.sandbox.airwallex.com/api/v1/files/upload');
    assert.equal(up.init.method, 'POST');
    const headers = up.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer tok');
    assert.equal(headers['Content-Type'], undefined, 'fetch sets the multipart boundary');
    const form = up.init.body as FormData;
    const file = form.get('file') as File;
    assert.equal(file.name, 'id-front.jpg');
    assert.equal(file.type, 'image/jpeg');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), jpeg);
    assert.equal(form.get('notes'), 'ID document front');
  });

  it('skips formats the File Service does not take', async () => {
    const { impl, calls } = fakeFetch(() => ({ status: 500, body: {} }));
    assert.equal(await adapter(impl).uploadIdentityDocument({ side: 'BACK', mime: 'image/webp', data: Buffer.from('RIFF') }), undefined);
    assert.equal(calls.length, 0);
  });

  it('sends the file ids in the cardholder identification', () => {
    const body = toCreateCardholderBody({
      type: 'INDIVIDUAL', email: 'a@b.c', name: { firstName: 'San', lastName: 'Zhang' }, dateOfBirth: '1990-02-03', nationality: 'US',
      address: { line1: '1 Main St', city: 'NYC', state: 'NY', postcode: '10001', country: 'US' },
      identification: { type: 'ID_CARD', number: 'X1', country: 'US', expiryDate: '2099-01-01', frontFileId: 'file_f', backFileId: 'file_b' },
      screeningConsent: true,
    });
    assert.equal(body.individual?.identification?.document_front_file_id, 'file_f');
    assert.equal(body.individual?.identification?.document_back_file_id, 'file_b');
  });
});

describe('Airwallex card reads', () => {
  it('carry the cardholder, nickname and limits (in minor units) for importing a card', () => {
    const card = fromCard({
      card_id: 'c1', card_status: 'ACTIVE', card_number: '411111******1111', brand: 'VISA', cardholder_id: 'ch1', nick_name: 'Ads',
      authorization_controls: {
        allowed_transaction_count: 'MULTIPLE',
        transaction_limits: { currency: 'USD', limits: [{ interval: 'ALL_TIME', amount: 50 }, { interval: 'PER_TRANSACTION', amount: 12.5 }] },
        allowed_merchant_countries: ['US'],
      },
    });
    assert.equal(card.providerCardholderId, 'ch1');
    assert.equal(card.nickname, 'Ads');
    assert.deepEqual(card.controls, {
      currency: 'USD',
      limits: [{ interval: 'ALL_TIME', amount: 5_000 }, { interval: 'PER_TRANSACTION', amount: 1_250 }],
      allowedMerchantCountries: ['US'],
    });
    assert.equal(fromCard({ card_id: 'c2', card_status: 'ACTIVE' }).controls, undefined);
  });
});

describe('Airwallex trace ids', () => {
  it('puts the trace id of a failed request in the error', async () => {
    const impl = (async (input: string | URL) => String(input).includes('/authentication/login')
      ? new Response(JSON.stringify({ token: 't', expires_at: new Date(Date.now() + 1_800_000).toISOString() }), { status: 201 })
      : new Response(JSON.stringify({ code: 'access_denied', message: 'Access is denied to this resource' }), { status: 403, headers: { 'x-awx-traceid': 'trace-123' } })) as typeof fetch;
    const err = await adapter(impl).getCard('card_1').catch((e: unknown) => e);
    assert.ok(err instanceof ProviderError);
    assert.equal(err.traceId, 'trace-123');
    assert.match(err.message, /\[trace: trace-123\]$/);
  });
});

describe('Airwallex RFIs', () => {
  it('lists the open requests that concern one cardholder, with the liveness link', async () => {
    const q = (source: string, extra: Record<string, unknown> = {}) => ({ id: `q_${source}`, sources: [{ id: source, type: 'CARDHOLDER' }], ...extra });
    const { impl, calls } = fakeFetch((url) => url.includes('/authentication/login')
      ? { status: 201, body: { token: 't', expires_at: new Date(Date.now() + 1_800_000).toISOString() } }
      : { status: 200, body: { items: [
        { id: 'rfi_a', status: 'ACTION_REQUIRED', active_request: { expires_at: '2099-01-01T00:00:00+0000', questions: [q('ch_1', { liveness: { status: 'NOT_STARTED', url: 'https://l.example/x' } }), q('ch_1', { key: 'ID_COPY', title: { en: 'ID copy', zh: '证件复印件' } })] } },
        { id: 'rfi_b', status: 'ACTION_REQUIRED', active_request: { questions: [q('ch_2')] } },
      ] } });
    const list = await adapter(impl).listCardholderRequests('ch_1');
    const rfiCall = calls.find((c) => c.url.includes('/api/v1/rfis'))!;
    assert.match(rfiCall.url, /types=CARDHOLDER/);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, 'rfi_a');
    assert.deepEqual(list[0]!.questions.map((x) => [x.key, x.title, x.liveness?.url, x.answered]), [
      ['LIVENESS', 'LIVENESS', 'https://l.example/x', false],
      ['ID_COPY', '证件复印件', undefined, false],
    ]);
  });
});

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

  it('sends only email and mobile for a DELEGATE cardholder', () => {
    const base = {
      email: 'a@example.com',
      mobileNumber: '+6591234567',
      name: { firstName: 'A', lastName: 'B' },
      dateOfBirth: '1990-01-01',
      address: { line1: '1 St', city: 'SG', postcode: '000001', country: 'SG' },
      screeningConsent: true,
    };
    assert.deepEqual(toCreateCardholderBody({ ...base, type: 'DELEGATE' }), {
      type: 'DELEGATE',
      email: 'a@example.com',
      mobile_number: '+6591234567',
    });
    const individual = toCreateCardholderBody({ ...base, type: 'INDIVIDUAL' }) as { individual?: { date_of_birth?: string } };
    assert.equal(individual.individual?.date_of_birth, '1990-01-01');
  });

  it('handles zero-decimal currencies', () => {
    const r = fromRemainingLimits({ currency: 'JPY', limits: [{ interval: 'ALL_TIME', amount: 1000, remaining: 250 }] });
    assert.deepEqual(r.limits[0], { interval: 'ALL_TIME', amount: 1000, remaining: 250 });
  });
});

describe('address state codes', () => {
  it('resolves codes, prefixed codes, English and Chinese names', () => {
    assert.equal(stateCode('US', 'ca'), 'CA');
    assert.equal(stateCode('US', 'US-NY'), 'NY');
    assert.equal(stateCode('US', 'new  york'), 'NY');
    assert.equal(stateCode('US', '加利福尼亚州'), 'CA');
    assert.equal(stateCode('AU', 'New South Wales'), 'NSW');
    assert.equal(stateCode('CA', '安大略省'), 'ON');
    assert.equal(stateCode('US', 'Atlantis'), undefined);
    assert.equal(stateCode('HK', 'Kowloon'), undefined);
  });

  it('sends Airwallex a state code, and no state for countries without one', () => {
    const body = (address: { line1: string; city: string; state?: string; postcode: string; country: string }) =>
      (toUpdateCardholderBody({ type: 'INDIVIDUAL', address }).individual as { address: { state?: string } }).address.state;
    assert.equal(body({ line1: '1 St', city: 'LA', state: 'California', postcode: '90001', country: 'US' }), 'CA');
    assert.equal(body({ line1: '1 St', city: 'HK', state: '九龙', postcode: '000000', country: 'HK' }), undefined);
    assert.equal(body({ line1: '1 St', city: 'X', state: 'Nowhere', postcode: '1', country: 'US' }), 'Nowhere', 'unknown: sent as typed, the upstream names the field');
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
      url.endsWith('/login') ? { status: 201, body: { token: 't' } } : { status, body: { code: 'invalid_argument', message: 'bad', source: 'individual.address.postcode' } },
    );
    const a = adapter(impl);
    await assert.rejects(a.getCard('x'), (e: unknown) => e instanceof ProviderError && !e.retryable && e.code === 'invalid_argument' && e.message.endsWith('bad [field: individual.address.postcode]'));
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

  const deliver = (payload: object) => {
    const b = JSON.stringify(payload);
    const ts = String(Date.now());
    return a.parseWebhook({ rawBody: b, headers: { 'x-timestamp': ts, 'x-signature': signAirwallexWebhook(SECRET, ts, b) } });
  };

  it('maps the documented Issuing events', () => {
    assert.equal((deliver({ id: 'e3', name: 'issuing.cardholder.incomplete', data: { object: { cardholder_id: 'ch' } } }) as { status: string }).status, 'INCOMPLETE');
    const reissue = deliver({ id: 'e4', name: 'issuing.reissue.succeeded', data: { card_id: 'c1', new_masked_card_number: '************4242', reissue_reason: 'CARD_RENEWAL' } });
    assert.deepEqual({ ...reissue, raw: undefined }, { kind: 'card.reissued', eventId: 'e4', providerCardId: 'c1', maskedPan: '************4242', raw: undefined });
    for (const name of ['issuing.transaction.succeeded', 'issuing.transaction.failed', 'issuing.card_transaction.cleared', 'issuing.card_transaction_lifecycle.modified']) {
      const ev = deliver({ id: name, name, data: { object: { card_id: 'c1', transaction_id: 't1' } } });
      assert.equal(ev.kind, 'card.activity', name);
    }
    // A transaction-event delivery that does not look like one still triggers a pull.
    assert.equal(deliver({ id: 'e5', name: 'issuing.card_transaction_event.enriched', data: { card_id: 'c1' } }).kind, 'card.activity');
    // Alerts carry no status and must not change the card.
    assert.equal(deliver({ id: 'e6', name: 'issuing.card.low_remaining_transaction_limit', data: { card_id: 'c1', card_status: 'ACTIVE' } }).kind, 'other');
    assert.equal(deliver({ id: 'e7', name: 'issuing.transaction_dispute.won', data: { id: 'd1' } }).kind, 'other');
  });
});
