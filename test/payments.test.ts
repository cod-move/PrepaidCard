// Admin settings (SMTP, card limits, BEpusdt), card-count limits, and wallet top-ups through BEpusdt.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices, type Services } from '../src/app.ts';
import { testDb } from './db.ts';
import { buildServer } from '../src/http/server.ts';
import { bepusdtSign } from '../src/payments/bepusdt.ts';
import { epaySign } from '../src/payments/epay.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';

const TOKEN = 'bepusdt-test-token';

// ---- fake BEpusdt: verifies the request signature like the real server, records orders ----
let fake: Server;
let fakeUrl = '';
const received: Array<Record<string, unknown>> = [];
const EPAY_KEY = 'epay-merchant-key';
const epayReceived: Array<Record<string, string>> = [];
before(async () => {
  fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url === '/mapi.php') {
        // Fake EPay: form body, MD5 signature, answers with a QR for WeChat and a link otherwise.
        const p = Object.fromEntries(new URLSearchParams(raw));
        epayReceived.push(p);
        res.setHeader('content-type', 'application/json');
        if (p.sign !== epaySign(p, EPAY_KEY) || p.pid !== '1001') return res.end(JSON.stringify({ code: -1, msg: '签名错误' }));
        return res.end(JSON.stringify(p.type === 'wxpay'
          ? { code: 1, msg: 'ok', trade_no: 'E2026001', qrcode: 'weixin://wxpay/bizpayurl?pr=abc' }
          : { code: 1, msg: 'ok', trade_no: 'E2026002', payurl: `${fakeUrl}/pay/alipay` }));
      }
      const body = JSON.parse(raw) as Record<string, unknown>;
      received.push(body);
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/api/v1/order/create-transaction') return res.end(JSON.stringify({ status_code: 404, message: 'not found' }));
      if (body.signature !== bepusdtSign(body, TOKEN)) return res.end(JSON.stringify({ status_code: 400, message: '签名错误' }));
      res.end(JSON.stringify({
        status_code: 200, message: 'success', request_id: '',
        data: {
          fiat: body.fiat, trade_type: body.trade_type, trade_id: `T${String(body.order_id).slice(0, 8)}`, order_id: body.order_id,
          amount: String(body.amount), actual_amount: (Number(body.amount) * 1.001).toFixed(2), token: 'TAddr123', status: 1,
          expiration_time: Math.floor(Date.now() / 1000) + 1200, payment_url: `${fakeUrl}/pay/x`,
        },
      }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
after(() => fake.close());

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

async function register() {
  const c = client();
  const email = `${randomUUID()}@example.com`;
  const res = await c('POST', '/auth/register', { email, password: 'passw0rd!' });
  const token = /token=([A-Za-z0-9_-]+)/.exec((await lastMail(email)).bodyText!)![1]!;
  await c('POST', '/auth/verify-email', { token });
  return { c, email, id: res.json().user.id as string };
}
async function stepUp(c: Client, email: string) {
  await c('POST', '/step-up/start');
  const code = /([0-9]{6})/.exec((await lastMail(email)).bodyText!)![1]!;
  assert.equal((await c('POST', '/step-up/verify', { code })).statusCode, 200);
}
async function admin() {
  const a = await register();
  await services.users.setRole(a.id, 'admin');
  await stepUp(a.c, a.email);
  return a;
}
const kyc = {
  type: 'INDIVIDUAL', email: 'a@example.com', name: { firstName: 'San', lastName: 'Zhang' }, dateOfBirth: '1990-02-03',
  address: { line1: '1 Main St', city: 'NYC', postcode: '10001', country: 'US' }, screeningConsent: true,
};

const notify = (body: Record<string, unknown>, token = TOKEN) =>
  app.inject({
    method: 'POST', url: '/payments/bepusdt/notify', headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ ...body, signature: bepusdtSign(body, token) }),
  });

describe('bepusdt signature', () => {
  it('matches the documented algorithm (sorted, empty skipped, token appended, md5)', () => {
    const p = { order_id: '1', amount: 42, notify_url: 'http://e/n', redirect_url: 'http://e/r', name: '', signature: 'x' };
    const expected = createHash('md5').update('amount=42&notify_url=http://e/n&order_id=1&redirect_url=http://e/r' + 'tok').digest('hex');
    assert.equal(bepusdtSign(p, 'tok'), expected);
    // 0 is kept (Go only skips nil and "").
    assert.notEqual(bepusdtSign({ a: 0 }, 't'), bepusdtSign({}, 't'));
  });
});

describe('admin settings', () => {
  it('stores SMTP with the password sealed and never returned', async () => {
    const a = await admin();
    const res = await a.c('POST', '/admin/settings/smtp', { enabled: true, host: 'smtp.example.com', port: 587, secure: false, user: 'mailer', password: 's3cret!', from: 'VCard <no-reply@example.com>' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().smtp.hasPassword, true);
    assert.equal(res.json().smtp.activeSource, 'settings');
    assert.ok(!res.body.includes('s3cret!'));
    const stored = (await services.db.prepare(`SELECT value_json FROM settings WHERE key = 'smtp'`).get() as { value_json: string }).value_json;
    assert.ok(!stored.includes('s3cret!'));
    assert.equal(services.settings.secret('smtp', 'password'), 's3cret!');
    // Omitting the password keeps it.
    await a.c('POST', '/admin/settings/smtp', { enabled: true, host: 'smtp2.example.com', port: 465, secure: true, user: 'mailer', from: '' });
    assert.equal(services.settings.secret('smtp', 'password'), 's3cret!');
    assert.ok(!JSON.stringify((await services.admin.auditLog()).items).includes('s3cret!'));
  });

  it('requires step-up for settings', async () => {
    const a = await register();
    await services.users.setRole(a.id, 'admin');
    assert.equal((await a.c('POST', '/admin/settings/cards', { defaultMaxCards: 3 })).json().error.code, 'step_up_required');
  });
});

describe('card limits', () => {
  it('applies the platform default and a per-user override; closed cards do not count', async () => {
    const a = await admin();
    await a.c('POST', '/admin/settings/cards', { defaultMaxCards: 2 });
    const u = await register();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const issue = () => u.c('POST', '/cards', { currency: 'USD', amount: 100 });
    const first = (await issue()).json();
    assert.equal((await issue()).statusCode, 201);
    const third = await issue();
    assert.equal(third.statusCode, 409);
    assert.equal(third.json().error.code, 'card_limit_reached');
    assert.deepEqual((await u.c('GET', '/me')).json().cardQuota.regular, { max: 2, used: 2 });

    await u.c('POST', `/cards/${first.id}/close`);
    assert.equal((await issue()).statusCode, 201);

    await a.c('POST', `/admin/users/${u.id}/max-cards`, { maxCards: 3 });
    assert.equal((await issue()).statusCode, 201);
    assert.equal((await issue()).statusCode, 409);
    await a.c('POST', `/admin/users/${u.id}/max-cards`, { maxCards: 0 }); // 0 = unlimited
    assert.equal((await issue()).statusCode, 201);
  });

  it('counts single-use cards apart from regular cards', async () => {
    const a = await admin();
    await a.c('POST', '/admin/settings/cards', { defaultMaxCards: 1, defaultMaxSingleUseCards: 2 });
    const u = await register();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const issue = (singleUse = false) => u.c('POST', '/cards', { currency: 'USD', amount: 100, singleUse });
    assert.equal((await issue()).statusCode, 201);
    assert.equal((await issue()).json().error.code, 'card_limit_reached');
    assert.equal((await issue(true)).statusCode, 201, 'regular cards do not use up the single-use quota');
    assert.equal((await issue(true)).statusCode, 201);
    const over = (await issue(true)).json();
    assert.equal(over.error.code, 'card_limit_reached');
    assert.match(over.error.message, /一次性卡/);
    assert.deepEqual((await u.c('GET', '/me')).json().cardQuota, { regular: { max: 1, used: 1 }, singleUse: { max: 2, used: 2 } });

    // Per-user override for one kind leaves the other alone; null goes back to the default.
    await a.c('POST', `/admin/users/${u.id}/max-cards`, { maxSingleUseCards: 3 });
    assert.equal((await services.users.get(u.id)).maxCards, null);
    assert.equal((await issue(true)).statusCode, 201);
    assert.equal((await issue()).statusCode, 409);
    await a.c('POST', `/admin/users/${u.id}/max-cards`, { maxCards: 2, maxSingleUseCards: null });
    assert.equal((await issue()).statusCode, 201);
    assert.deepEqual((await u.c('GET', '/me')).json().cardQuota, { regular: { max: 2, used: 2 }, singleUse: { max: 2, used: 3 } });
  });
});

describe('currency settings', () => {
  it('limits card and top-up currencies; top-up is further limited by the gateway', async () => {
    const a = await admin();
    const u = await register();
    // Defaults: all platform currencies for cards; the dev mock gateway takes USD top-ups.
    const me0 = (await u.c('GET', '/me')).json();
    assert.deepEqual(me0.currencies, { card: ['USD', 'EUR', 'GBP', 'HKD', 'SGD', 'AUD'], deposit: ['USD'] });

    assert.equal((await a.c('POST', '/admin/settings/currencies', { card: [], deposit: ['USD'] })).statusCode, 400);
    const saved = await a.c('POST', '/admin/settings/currencies', { card: ['USD', 'HKD'], deposit: ['USD', 'HKD'] });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().currencies.card, ['USD', 'HKD']);
    assert.deepEqual((await u.c('GET', '/me')).json().currencies, { card: ['USD', 'HKD'], deposit: ['USD', 'HKD'] });

    await u.c('POST', '/dev/deposit', { currency: 'EUR', amount: 10_000 });
    const eur = await u.c('POST', '/cards', { currency: 'EUR', amount: 100 });
    assert.equal(eur.json().error.code, 'currency_unsupported');
    assert.equal((await u.c('POST', '/deposits', { currency: 'EUR', amount: 1_000 })).json().error.code, 'currency_unsupported');
    assert.equal((await u.c('POST', '/deposits', { currency: 'HKD', amount: 1_000 })).statusCode, 201);

    // BEpusdt cannot price HKD: it is dropped from the top-up options while BEpusdt is the gateway.
    const cfg = { enabled: true, baseUrl: fakeUrl, token: TOKEN, tradeType: 'usdt.trc20', timeout: 1200, rate: '', minAmount: 500, maxAmount: 100_000 };
    assert.equal((await a.c('POST', '/admin/settings/bepusdt', cfg)).statusCode, 200);
    const view = (await a.c('GET', '/admin/settings')).json().currencies;
    assert.equal(view.gateway, 'bepusdt');
    assert.ok(!view.gatewaySupports.includes('HKD'));
    assert.deepEqual((await u.c('GET', '/deposits/options')).json().currencies, ['USD']);
  });
});

describe('BEpusdt top-up', () => {
  async function setup() {
    const a = await admin();
    const cfg = { enabled: true, baseUrl: fakeUrl, token: TOKEN, tradeType: 'usdt.trc20', currencies: ['USD'], timeout: 1200, rate: '', minAmount: 500, maxAmount: 100_000 };
    const res = await a.c('POST', '/admin/settings/bepusdt', cfg);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().bepusdt.hasToken, true);
    assert.equal(res.json().deposits.gateway, 'bepusdt');
    await a.c('POST', '/admin/fee-rules', { kind: 'DEPOSIT', currency: 'USD', rateBps: 100 });
    const u = await register();
    return { a, u };
  }

  it('creates a signed order for the amount to credit plus fee, credits once on a verified PAID callback', async () => {
    const { a, u } = await setup();
    const opts = (await u.c('GET', '/deposits/options')).json();
    assert.deepEqual(opts, {
      available: true, gateway: 'bepusdt', label: opts.label, currencies: ['USD'], minAmount: 500, maxAmount: 100_000,
      methods: [{ id: 'bepusdt', gateway: 'bepusdt', method: null, label: opts.label, currencies: ['USD'], minAmount: 500, maxAmount: 100_000 }],
    });
    assert.equal((await u.c('POST', '/deposits', { currency: 'USD', amount: 100 })).json().error.code, 'amount_out_of_range');

    // The user asks for 28.80 to land in the wallet: with a 1% fee they pay 29.10 (29.10 - ceil(0.291) = 28.80).
    const res = await u.c('POST', '/deposits', { currency: 'USD', amount: 2_880 });
    assert.equal(res.statusCode, 201, res.body);
    const order = res.json();
    assert.equal(order.status, 'PENDING');
    assert.equal(order.amount, 2_910);
    assert.equal(order.fee, 30);
    assert.equal(order.creditAmount, 2_880);
    // A fee change after the order is placed does not change what it credits.
    await a.c('POST', '/admin/fee-rules', { kind: 'DEPOSIT', currency: 'USD', rateBps: 500 });
    assert.equal(order.payAddress, 'TAddr123');
    assert.match(order.payUrl, /\/pay\/x$/);
    const sent = received.at(-1)!;
    assert.equal(sent.amount, 29.1);
    assert.equal(sent.fiat, 'USD');
    assert.equal(sent.notify_url, 'http://localhost:3000/payments/bepusdt/notify');

    const paid = { trade_id: order.providerTradeId, order_id: order.id, amount: 29.1, actual_amount: '29.13', token: 'TAddr123', block_transaction_id: '0xabc', status: 2 };
    // Forged signature → rejected, nothing credited.
    assert.equal((await notify(paid, 'wrong-token')).statusCode, 401);
    // Wrong amount → rejected.
    assert.equal((await notify({ ...paid, amount: 28.8 })).statusCode, 409);

    const ok = await notify(paid);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body, 'ok');
    assert.equal((await notify(paid)).statusCode, 200); // gateway retry
    const me = (await u.c('GET', '/me')).json();
    assert.equal(me.balances.find((b: { currency: string }) => b.currency === 'USD').available, 2_880);
    const after = (await u.c('GET', `/deposits/${order.id}`)).json();
    assert.equal(after.status, 'PAID');
    assert.equal(after.txId, '0xabc');
  });

  it('expires on a status-3 callback; a late PAID still credits; admins can confirm manually', async () => {
    const { a, u } = await setup();
    const o1 = (await u.c('POST', '/deposits', { currency: 'USD', amount: 1_000 })).json();
    await notify({ trade_id: o1.providerTradeId, order_id: o1.id, amount: 10.11, actual_amount: '10.12', token: 'TAddr123', block_transaction_id: '', status: 3 });
    assert.equal((await u.c('GET', `/deposits/${o1.id}`)).json().status, 'EXPIRED');
    await notify({ trade_id: o1.providerTradeId, order_id: o1.id, amount: 10.11, actual_amount: '10.12', token: 'TAddr123', block_transaction_id: '0x1', status: 2 });
    assert.equal((await u.c('GET', `/deposits/${o1.id}`)).json().status, 'PAID');

    const o2 = (await u.c('POST', '/deposits', { currency: 'USD', amount: 1_000 })).json();
    const manual = await a.c('POST', `/admin/deposits/${o2.id}/mark-paid`, { reason: '链上已确认', txId: '0x2' });
    assert.equal(manual.statusCode, 200, manual.body);
    assert.equal((await a.c('POST', `/admin/deposits/${o2.id}/mark-paid`, { reason: '重复' })).statusCode, 409);
    const bal = (await u.c('GET', '/me')).json().balances.find((b: { currency: string }) => b.currency === 'USD').available;
    assert.equal(bal, 2 * 1_000);
    const list = (await a.c('GET', '/admin/deposits?status=PAID')).json();
    assert.equal(list.total, 2);
  });

  it('other users cannot see an order; unknown orders are rejected', async () => {
    const { u } = await setup();
    const o = (await u.c('POST', '/deposits', { currency: 'USD', amount: 1_000 })).json();
    const other = await register();
    assert.equal((await other.c('GET', `/deposits/${o.id}`)).statusCode, 404);
    assert.equal((await notify({ trade_id: 'x', order_id: randomUUID(), amount: 10, status: 2 })).statusCode, 404);
  });

  it('falls back to the mock gateway in dev, with simulated payment', async () => {
    const u = await register();
    assert.equal((await u.c('GET', '/deposits/options')).json().gateway, 'mock');
    const o = (await u.c('POST', '/deposits', { currency: 'USD', amount: 1_000 })).json();
    assert.equal((await u.c('POST', `/dev/deposits/${o.id}/simulate-paid`)).statusCode, 200);
    assert.equal((await u.c('GET', `/deposits/${o.id}`)).json().status, 'PAID');
  });
});

describe('EPay (易支付) top-up', () => {
  const cfg = (over: Record<string, unknown> = {}) => ({
    enabled: true, baseUrl: fakeUrl, pid: '1001', key: EPAY_KEY, mode: 'mapi', types: ['alipay', 'wxpay'],
    rates: { USD: '7.20' }, timeoutMinutes: 30, minAmount: 500, maxAmount: 100_000, ...over,
  });
  /** What the EPay site sends back: signed with the merchant key. */
  const signed = (p: Record<string, string>, key = EPAY_KEY) => new URLSearchParams({ ...p, sign: epaySign(p, key), sign_type: 'MD5' }).toString();
  const paidParams = (orderId: string, money: string) => ({
    pid: '1001', trade_no: 'E2026001', out_trade_no: orderId, type: 'wxpay', name: 'VCard 钱包充值', money, trade_status: 'TRADE_SUCCESS', api_trade_no: '4200001',
  });
  const usd = async (u: { c: (m: 'GET' | 'POST', url: string, body?: unknown) => Promise<{ json(): any }> }) =>
    ((await u.c('GET', '/me')).json().balances.find((b: { currency: string }) => b.currency === 'USD')?.available ?? 0);

  it('validates its settings and lists its methods next to BEpusdt', async () => {
    const a = await admin();
    assert.equal((await a.c('POST', '/admin/settings/epay', cfg({ key: '' }))).json().error.code, 'epay_incomplete');
    assert.equal((await a.c('POST', '/admin/settings/epay', cfg({ rates: {} }))).json().error.code, 'epay_no_rate');
    assert.equal((await a.c('POST', '/admin/settings/epay', cfg({ rates: { USD: 'abc' } }))).statusCode, 400);
    const saved = await a.c('POST', '/admin/settings/epay', cfg());
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().epay.hasKey, true);
    assert.equal(saved.json().epay.key, undefined, 'the key is never sent back');
    assert.equal(saved.json().epay.notifyUrl, 'http://localhost:3000/payments/epay/notify');
    await a.c('POST', '/admin/settings/bepusdt', { enabled: true, baseUrl: fakeUrl, token: TOKEN, tradeType: 'usdt.trc20', timeout: 1200, rate: '', minAmount: 500, maxAmount: 100_000 });

    const u = await register();
    const opts = (await u.c('GET', '/deposits/options')).json();
    assert.deepEqual(opts.methods.map((m: { id: string }) => m.id), ['bepusdt', 'epay:alipay', 'epay:wxpay']);
    assert.deepEqual(opts.methods[1].pay, { currency: 'CNY', rates: { USD: '7.20' } });
    assert.equal((await u.c('POST', '/deposits', { currency: 'USD', amount: 1_000, method: 'epay:qqpay' })).json().error.code, 'method_unavailable');
  });

  it('places an API order in CNY, credits once on a verified notification, rejects forgeries', async () => {
    const a = await admin();
    await a.c('POST', '/admin/settings/epay', cfg());
    await a.c('POST', '/admin/fee-rules', { kind: 'DEPOSIT', currency: 'USD', rateBps: 100 });
    const u = await register();
    // 28.80 to land, 1% fee → pays 29.10 USD = 209.52 CNY at 7.20.
    const res = await u.c('POST', '/deposits', { currency: 'USD', amount: 2_880, method: 'epay:wxpay' });
    assert.equal(res.statusCode, 201, res.body);
    const order = res.json();
    assert.equal(order.amount, 2_910);
    assert.equal(order.payAmount, '209.52');
    assert.equal(order.payMethod, 'epay.wxpay');
    assert.equal(order.providerTradeId, 'E2026001');
    const sent = epayReceived.at(-1)!;
    assert.equal(sent.money, '209.52');
    assert.equal(sent.type, 'wxpay');
    assert.equal(sent.out_trade_no, order.id);
    assert.equal(sent.notify_url, 'http://localhost:3000/payments/epay/notify');
    assert.equal(sent.return_url, `http://localhost:3000/payments/epay/return/${order.id}`);
    assert.match((await u.c('GET', `/deposits/${order.id}`)).json().payQr, /^data:image\/svg\+xml/, 'WeChat QR rendered');

    const notify = (qs: string) => app.inject({ method: 'GET', url: `/payments/epay/notify?${qs}` });
    const p = paidParams(order.id, '209.52');
    assert.equal((await notify(signed(p, 'wrong-key'))).statusCode, 401);
    assert.equal((await notify(signed({ ...p, pid: '9999' }))).statusCode, 401);
    assert.equal((await notify(signed({ ...p, money: '1.00' }))).statusCode, 409);
    assert.equal(await usd(u), 0);

    const ok = await notify(signed(p));
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body, 'success');
    assert.equal((await notify(signed(p))).body, 'success', 'retries are acknowledged');
    assert.equal(await usd(u), 2_880);
    const after = (await u.c('GET', `/deposits/${order.id}`)).json();
    assert.equal(after.status, 'PAID');
    assert.equal(after.txId, '4200001');
  });

  it('submit mode: signed cashier link; a form POST or the signed return page credits the order', async () => {
    const a = await admin();
    await a.c('POST', '/admin/settings/epay', cfg({ mode: 'submit', rates: { USD: '7', HKD: '0.92' } }));
    await a.c('POST', '/admin/settings/currencies', { card: ['USD', 'HKD'], deposit: ['USD', 'HKD'] });
    const u = await register();

    const o1 = (await u.c('POST', '/deposits', { currency: 'USD', amount: 1_000, method: 'epay:alipay' })).json();
    assert.equal(o1.payAmount, '70.00');
    assert.equal(o1.providerTradeId, '');
    const link = new URL(o1.payUrl);
    assert.equal(link.origin + link.pathname, `${fakeUrl}/submit.php`);
    const q = Object.fromEntries(link.searchParams);
    assert.equal(q.sign, epaySign(q, EPAY_KEY));
    assert.equal(q.type, 'alipay');

    // Some sites POST the notification as a form.
    const post = await app.inject({ method: 'POST', url: '/payments/epay/notify', payload: signed({ ...paidParams(o1.id, '70.00'), type: 'alipay' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(post.body, 'success');
    assert.equal((await u.c('GET', `/deposits/${o1.id}`)).json().providerTradeId, 'E2026001', 'trade no learnt from the callback');

    // Notification lost: the payer's signed return still credits, then lands on the order page.
    const o2 = (await u.c('POST', '/deposits', { currency: 'HKD', amount: 1_000, method: 'epay:alipay' })).json();
    assert.equal(o2.payAmount, '9.20');
    const back = await app.inject({ method: 'GET', url: `/payments/epay/return/${o2.id}?${signed({ ...paidParams(o2.id, '9.20'), trade_no: 'E2026003' })}` });
    assert.equal(back.statusCode, 302);
    assert.equal(back.headers.location, `/#/deposits/${o2.id}`);
    assert.equal((await u.c('GET', `/deposits/${o2.id}`)).json().status, 'PAID');
    // A forged return just redirects.
    const o3 = (await u.c('POST', '/deposits', { currency: 'USD', amount: 1_000, method: 'epay:alipay' })).json();
    const forged = await app.inject({ method: 'GET', url: `/payments/epay/return/${o3.id}?${signed(paidParams(o3.id, '70.00'), 'x')}` });
    assert.equal(forged.statusCode, 302);
    assert.equal((await u.c('GET', `/deposits/${o3.id}`)).json().status, 'PENDING');
  });
});
