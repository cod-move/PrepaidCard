// Issuing channels managed from the admin console, card products bound to a channel, and
// per-product fees (issue fee + FX fee) overriding the platform defaults.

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

async function boot(fresh = true) {
  if (fresh) db = await testDb();
  app = await buildServer({
    apiKey: 'k'.repeat(16),
    logger: false,
    webApp: { cookieSecure: false, devTools: true },
    services: async () => (services = await buildServices(db, new ProviderRegistry([new MockAdapter()], 'mock'), undefined, { enableDevTools: true })),
  });
}
beforeEach(() => boot());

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

describe('channel management', () => {
  it('lists env channels; creates, defaults, disables and deletes admin channels', async () => {
    const a = await admin();
    const list = await ok(a('GET', '/admin/channels'));
    assert.deepEqual(list.items.map((c: any) => [c.name, c.source, c.isDefault, c.enabled]), [['mock', 'env', true, true]]);

    assert.equal((await a('POST', '/admin/channels', { name: 'Bad Name', type: 'mock', displayName: 'x' })).statusCode, 400);
    const b = await ok(a('POST', '/admin/channels', { name: 'mock-b', type: 'mock', displayName: '备用渠道' }), 201);
    assert.deepEqual([b.source, b.enabled, b.isDefault, b.webhookUrl.endsWith('/webhooks/mock-b')], ['admin', true, false, true]);
    assert.equal((await a('POST', '/admin/channels', { name: 'mock-b', type: 'mock', displayName: 'dup' })).json().error.code, 'channel_exists');
    assert.ok(services.providers.has('mock-b'), 'registered live, no restart');
    assert.equal((await ok(a('POST', '/admin/channels/mock-b/test'))).ok, true);

    // The default channel cannot be disabled; switch first.
    assert.equal((await a('POST', '/admin/channels/mock/disable', { reason: '维护' })).json().error.code, 'channel_is_default');
    await ok(a('POST', '/admin/channels/mock-b/default'));
    assert.equal(services.providers.defaultNameOf(), 'mock-b');
    await ok(a('POST', '/admin/channels/mock/disable', { reason: '维护' }));
    assert.equal(services.providers.issuable('mock'), false);
    assert.equal((await a('POST', '/admin/channels/mock/default')).json().error.code, 'channel_unavailable');

    // Env channels are read-only; unused admin channels can be deleted.
    assert.equal((await a('POST', '/admin/channels/mock', { displayName: '主渠道', config: {} })).json().error.code, 'channel_env_readonly');
    await ok(a('POST', '/admin/channels/mock', { displayName: '主渠道' }));
    await ok(a('POST', '/admin/channels/mock/enable'));
    await ok(a('POST', '/admin/channels/mock/default'));
    await ok(a('POST', '/admin/channels/mock-b/delete'));
    assert.equal(services.providers.has('mock-b'), false);
    const after = await ok(a('GET', '/admin/channels'));
    assert.deepEqual(after.items.map((c: any) => [c.name, c.displayName]), [['mock', '主渠道']]);
  });

  it('stores Airwallex credentials sealed, never returns them, and keeps them when left empty', async () => {
    const a = await admin();
    const base = { name: 'awx-hk', type: 'airwallex', displayName: 'Airwallex HK' };
    const missing = await a('POST', '/admin/channels', { ...base, config: { clientId: 'cid' } });
    assert.equal(missing.json().error.code, 'channel_config_invalid');
    const ch = await ok(a('POST', '/admin/channels', { ...base, config: { clientId: 'cid', apiKey: 'sk_live_SECRET', webhookSecret: 'whsec_SECRET', environment: 'sandbox' } }), 201);
    assert.equal(ch.type, 'airwallex');
    assert.equal(ch.config.hasApiKey, true);
    assert.equal(ch.config.hasRemoteAuthSecret, false);
    assert.equal(ch.capabilities.secureIframe, true);
    assert.ok(!JSON.stringify(ch).includes('SECRET'));
    const row = await db.prepare(`SELECT config_sealed FROM channels WHERE name = 'awx-hk'`).get() as { config_sealed: string };
    assert.ok(!row.config_sealed.includes('SECRET'));

    // Update without secrets keeps them; adding the remote-auth secret enables WALLET cards.
    const up = await ok(a('POST', '/admin/channels/awx-hk', { displayName: 'Airwallex HK', config: { clientId: 'cid2', remoteAuthSecret: 'ra_SECRET' } }));
    assert.deepEqual([up.config.clientId, up.config.hasApiKey, up.capabilities.walletCards], ['cid2', true, true]);
    const audit = JSON.stringify((await ok(a('GET', '/admin/audit'))).items);
    assert.ok(audit.includes('channel.update') && !audit.includes('SECRET'));
  });

  it('reloads admin channels, their state and the default after a restart', async () => {
    const a = await admin();
    await ok(a('POST', '/admin/channels', { name: 'mock-b', type: 'mock', displayName: 'B' }), 201);
    await ok(a('POST', '/admin/channels/mock-b/default'));
    await ok(a('POST', '/admin/channels/mock/disable', { reason: '维护中' }));
    await boot(false);
    await app.ready();
    assert.equal(services.providers.defaultNameOf(), 'mock-b');
    assert.equal(services.providers.issuable('mock'), false);
    assert.equal(services.providers.issuable('mock-b'), true);
  });

  it('falls back to the first enabled channel when DEFAULT_PROVIDER names no channel', async () => {
    // DEFAULT_PROVIDER=airwallex with no env credentials; the only channel was added in the admin console.
    const bootMissing = async () => {
      app = await buildServer({
        apiKey: 'k'.repeat(16), logger: false, webApp: { cookieSecure: false, devTools: true },
        services: async () => (services = await buildServices(db, new ProviderRegistry([], 'airwallex'), undefined, { enableDevTools: true })),
      });
      await app.ready();
    };
    await bootMissing();
    const a = await admin();
    await ok(a('POST', '/admin/channels', { name: 'mock-hk', type: 'mock', displayName: 'HK' }), 201);
    assert.equal(services.providers.defaultNameOf(), 'mock-hk');
    assert.ok((await ok(a('GET', '/admin/channels'))).items.find((c: { name: string; isDefault: boolean }) => c.name === 'mock-hk').isDefault);

    const u = await user();
    const ch = await services.cardholders.create(u.id, { type: 'DELEGATE', email: u.email });
    assert.equal(ch.provider, 'mock-hk');

    // Same after a restart, without anyone choosing a default.
    await bootMissing();
    assert.equal(services.providers.defaultNameOf(), 'mock-hk');
    assert.equal((await services.cardholders.active(u.id))?.id, ch.id);
  });
});

describe('card products bound to a channel', () => {
  it('issues on the product channel; disabled channels hide their products but keep existing cards working', async () => {
    const a = await admin();
    await ok(a('POST', '/admin/channels', { name: 'mock-b', type: 'mock', displayName: 'B' }), 201);
    assert.equal((await a('POST', '/admin/products', { name: 'No channel' })).json().error.code, 'channel_required');
    assert.equal((await a('POST', '/admin/products', { name: 'X', provider: 'nope' })).json().error.code, 'unknown_channel');
    const pa = await ok(a('POST', '/admin/products', { name: 'A 卡', provider: 'mock', sortOrder: 1 }), 201);
    const pb = await ok(a('POST', '/admin/products', { name: 'B 卡', provider: 'mock-b', sortOrder: 2 }), 201);
    assert.equal(pb.channel, 'mock-b');

    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const cb = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 1_000, productId: pb.id }), 201);
    assert.equal((await services.cards.get(cb.id)).provider, 'mock-b');
    const ca = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 1_000 }), 201);
    assert.deepEqual([ca.productId, (await services.cards.get(ca.id)).provider], [pa.id, 'mock'], 'default = first product on an issuable channel');
    const holders = (await services.cardholders.listByUser(u.id)).map((h) => h.provider).sort();
    assert.deepEqual(holders, ['mock', 'mock-b'], 'one cardholder per channel');

    await ok(a('POST', '/admin/channels/mock-b/disable', { reason: '暂停' }));
    const pricing = await ok(u.c('GET', '/pricing?currency=USD'));
    assert.deepEqual(pricing.products.map((p: any) => p.name), ['A 卡']);
    assert.equal((await u.c('POST', '/cards', { currency: 'USD', amount: 1_000, productId: pb.id })).json().error.code, 'product_unavailable');
    assert.equal((await ok(u.c('POST', `/cards/${cb.id}/freeze`))).status, 'INACTIVE', 'existing cards still managed');
    assert.equal((await a('POST', '/admin/channels/mock-b/delete')).json().error.code, 'channel_in_use');
  });

  it('per-product issue and FX fees override the platform defaults', async () => {
    const a = await admin();
    await ok(a('POST', '/admin/fee-rules', { kind: 'FX', rateBps: 200 }));
    await ok(a('POST', '/admin/fee-rules', { kind: 'ISSUE', currency: 'USD', fixedAmount: 100 }));
    const std = await ok(a('POST', '/admin/products', { name: '标准卡', provider: 'mock', sortOrder: 1 }), 201);
    const pro = await ok(a('POST', '/admin/products', {
      name: '跨境卡', provider: 'mock', sortOrder: 2, fees: { issueFee: { currency: 'USD', amount: 300 }, fxRateBps: 50 },
    }), 201);
    assert.deepEqual(pro.fees, { issueFee: { currency: 'USD', amount: 300 }, singleUseIssueFee: null, fxRateBps: 50 });
    assert.deepEqual(std.fees, { issueFee: null, singleUseIssueFee: null, fxRateBps: null });

    const u = await user();
    const pricing = await ok(u.c('GET', '/pricing?currency=USD'));
    assert.deepEqual(pricing.products.map((p: any) => [p.name, p.issueFee, p.fxBps]), [['标准卡', 100, 200], ['跨境卡', 300, 50]]);

    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 100_000 });
    const pay = async (cardId: string) =>
      (await ok(u.c('POST', `/dev/cards/${cardId}/simulate`, { amount: 10_000, merchantName: 'Shop', mcc: '5411', merchantCurrency: 'EUR' }))).transaction.feeAmount;
    const c1 = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 20_000, productId: std.id }), 201);
    const c2 = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 20_000, productId: pro.id }), 201);
    assert.deepEqual([c1.issueFee, c2.issueFee], [100, 300]);
    assert.deepEqual([await pay(c1.id), await pay(c2.id)], [200, 50]);

    // Clearing an override falls back to the default.
    const cleared = await ok(a('POST', `/admin/products/${pro.id}`, { name: '跨境卡', fees: { fxRateBps: null } }));
    assert.deepEqual(cleared.fees, { issueFee: { currency: 'USD', amount: 300 }, singleUseIssueFee: null, fxRateBps: null });
    assert.equal(cleared.provider, 'mock', 'channel unchanged when omitted');
    assert.equal((await a('POST', '/admin/fee-rules', { kind: 'DEPOSIT', productId: pro.id, rateBps: 10 })).statusCode, 400);
  });
});

describe('single-use issue fee', () => {
  it('uses the single-use rule when one matches, else the regular issue fee', async () => {
    const a = await admin();
    const p = await ok(a('POST', '/admin/products', { name: '标准卡', provider: 'mock', fees: { issueFee: { currency: 'USD', amount: 300 } } }), 201);
    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 100_000 });
    const issue = (singleUse: boolean) => ok(u.c('POST', '/cards', { currency: 'USD', amount: 1_000, productId: p.id, singleUse }), 201);
    // No single-use rule: single-use cards pay the product's issue fee.
    assert.equal((await issue(true)).issueFee, 300);
    let pricing = await ok(u.c('GET', '/pricing?currency=USD'));
    assert.deepEqual([pricing.products[0].issueFee, pricing.products[0].singleUseIssueFee], [300, 300]);

    // Platform default for single-use cards applies when the product has no single-use fee of its own.
    await ok(a('POST', '/admin/fee-rules', { kind: 'ISSUE_SINGLE_USE', currency: 'USD', fixedAmount: 50 }));
    assert.equal((await issue(true)).issueFee, 50);
    assert.equal((await issue(false)).issueFee, 300, 'regular cards are unaffected');

    // The product's own single-use fee wins; null removes it.
    const saved = await ok(a('POST', `/admin/products/${p.id}`, { name: '标准卡', fees: { singleUseIssueFee: { currency: 'USD', amount: 0 } } }));
    assert.deepEqual(saved.fees, { issueFee: { currency: 'USD', amount: 300 }, singleUseIssueFee: { currency: 'USD', amount: 0 }, fxRateBps: null });
    assert.equal((await issue(true)).issueFee, 0);
    pricing = await ok(u.c('GET', '/pricing?currency=USD'));
    assert.deepEqual([pricing.products[0].singleUseIssueFee, pricing.defaultSingleUseIssueFee], [0, 50]);
    await ok(a('POST', `/admin/products/${p.id}`, { name: '标准卡', fees: { singleUseIssueFee: null } }));
    assert.equal((await issue(true)).issueFee, 50);
  });
});

describe('single-use cards and card amount ranges', () => {
  it('channels can turn single-use cards off; products choose card types', async () => {
    const a = await admin();
    const mock = (await ok(a('GET', '/admin/channels'))).items[0];
    assert.deepEqual([mock.singleUseSupported, mock.capabilities.singleUse], [true, true]);
    const off = await ok(a('POST', '/admin/channels/mock', { singleUse: false }));
    assert.deepEqual([off.singleUseSupported, off.capabilities.singleUse], [true, false]);

    assert.equal((await a('POST', '/admin/products', { name: 'SU', provider: 'mock', cardTypes: 'SINGLE_USE' })).json().error.code, 'single_use_unavailable');
    const all = await ok(a('POST', '/admin/products', { name: '通用卡', provider: 'mock', sortOrder: 1 }), 201);
    assert.deepEqual([all.cardTypes, all.singleUseAvailable], ['ALL', false]);

    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 100_000 });
    let pricing = await ok(u.c('GET', '/pricing?currency=USD'));
    assert.deepEqual([pricing.products[0].regular, pricing.products[0].singleUse], [true, false]);
    assert.equal((await u.c('POST', '/cards', { currency: 'USD', amount: 1_000, singleUse: true })).json().error.code, 'single_use_unavailable');

    await ok(a('POST', '/admin/channels/mock', { singleUse: true }));
    const su = await ok(a('POST', '/admin/products', { name: '一次性卡', provider: 'mock', sortOrder: 2, cardTypes: 'SINGLE_USE' }), 201);
    pricing = await ok(u.c('GET', '/pricing?currency=USD'));
    assert.deepEqual(pricing.products.map((p: any) => [p.name, p.regular, p.singleUse]), [['通用卡', true, true], ['一次性卡', false, true]]);
    assert.equal((await u.c('POST', '/cards', { currency: 'USD', amount: 1_000, productId: su.id })).json().error.code, 'card_type_unavailable');
    const card = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 1_000, productId: su.id, singleUse: true }), 201);
    assert.equal(card.controls.singleUse, true);

    // The switch survives a restart.
    await boot(false);
    assert.equal(services.providers.singleUse('mock'), true);
    await ok(a('POST', '/admin/channels/mock', { singleUse: false }));
    await boot(false);
    assert.equal(services.providers.singleUse('mock'), false);
  });

  it('enforces platform default and per-product amount ranges, separately for single-use cards', async () => {
    const a = await admin();
    await ok(a('POST', '/admin/settings/cards', { defaultMaxCards: 0, regular: { min: 500, max: 50_000 }, singleUse: { min: 100, max: 5_000 } }));
    const std = await ok(a('POST', '/admin/products', { name: '标准卡', provider: 'mock', sortOrder: 1 }), 201);
    const big = await ok(a('POST', '/admin/products', { name: '大额卡', provider: 'mock', sortOrder: 2, limits: { regular: { min: 10_000, max: 0 } } }), 201);
    assert.deepEqual(big.ranges, { regular: { min: 10_000, max: 0 }, singleUse: { min: 100, max: 5_000 } });
    assert.equal((await a('POST', '/admin/products', { name: 'bad', provider: 'mock', limits: { regular: { min: 500, max: 100 } } })).statusCode, 400);

    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 1_000_000 });
    const issue = (body: object) => u.c('POST', '/cards', { currency: 'USD', ...body });
    assert.equal((await issue({ amount: 400, productId: std.id })).json().error.code, 'amount_below_min');
    assert.equal((await issue({ amount: 60_000, productId: std.id })).json().error.code, 'amount_above_max');
    assert.equal((await issue({ amount: 6_000, productId: std.id, singleUse: true })).json().error.code, 'amount_above_max', 'single-use range');
    await ok(issue({ amount: 5_000, productId: std.id, singleUse: true }), 201);
    const reg = await ok(issue({ amount: 40_000, productId: std.id }), 201);
    assert.equal((await issue({ amount: 5_000, productId: big.id })).json().error.code, 'amount_below_min', 'product range wins');
    await ok(issue({ amount: 200_000, productId: big.id }), 201);
    // WALLET cards: the per-transaction limit counts when there is no lifetime cap.
    assert.equal((await issue({ fundingMode: 'WALLET', perTransactionLimit: 100, productId: std.id })).json().error.code, 'amount_below_min');

    // Top-ups cannot push a card past the max.
    assert.equal((await u.c('POST', `/cards/${reg.id}/top-up`, { amount: 20_000 })).json().error.code, 'amount_above_max');
    assert.equal((await ok(u.c('POST', `/cards/${reg.id}/top-up`, { amount: 10_000 }))).allocatedAmount, 50_000);

    const pricing = await ok(u.c('GET', '/pricing?currency=USD'));
    assert.deepEqual(pricing.defaults.ranges, { regular: { min: 500, max: 50_000 }, singleUse: { min: 100, max: 5_000 } });
  });
});

describe('admin card limits', () => {
  const bal = async (id: string) => (await services.wallet.balances(id)).find((b) => b.currency === 'USD')!;
  const upstreamLimits = (providerCardId: string) => (services.providers.get('mock') as MockAdapter).cards.get(providerCardId)!.input.controls.limits;

  it('raises and lowers a prefunded card, moving money between wallet and card, not below what was spent', async () => {
    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const card = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 5_000 }), 201);
    assert.deepEqual([(await bal(u.id)).available, (await bal(u.id)).reserved], [5_000, 5_000]);

    // Users cannot, and admins need a fresh second factor.
    assert.equal((await u.c('POST', `/admin/cards/${card.id}/limits`, { amount: 8_000, reason: 'test' })).statusCode, 403);
    const a = await admin();
    const raised = await ok(a('POST', `/admin/cards/${card.id}/limits`, { amount: 8_000, perTransactionLimit: 2_000, reason: '客户提额' }));
    assert.equal(raised.allocatedAmount, 8_000);
    assert.deepEqual([(await bal(u.id)).available, (await bal(u.id)).reserved], [2_000, 8_000]);
    assert.deepEqual(upstreamLimits(card.providerCardId), [{ interval: 'ALL_TIME', amount: 8_000 }, { interval: 'PER_TRANSACTION', amount: 2_000 }]);

    // Ignores product ranges but not the wallet.
    assert.equal((await a('POST', `/admin/cards/${card.id}/limits`, { amount: 50_000, reason: 'too much' })).statusCode, 402, 'wallet short');
    assert.equal((await services.cards.get(card.id)).allocatedAmount, 8_000, 'nothing changed');
    assert.equal((await a('POST', `/admin/cards/${card.id}/limits`, { perTransactionLimit: 9_000, reason: 'x1' })).json().error.code, 'invalid_limit');

    (services.providers.get('mock') as MockAdapter).spent.set(card.providerCardId, 3_000);
    assert.equal((await a('GET', `/admin/cards/${card.id}/limits`)).json().limits[0].remaining, 5_000);
    assert.equal((await a('POST', `/admin/cards/${card.id}/limits`, { amount: 2_500, reason: '降额' })).json().error.code, 'amount_below_used');
    const lowered = await ok(a('POST', `/admin/cards/${card.id}/limits`, { amount: 4_000, perTransactionLimit: null, reason: '降额' }));
    assert.equal(lowered.allocatedAmount, 4_000);
    assert.deepEqual(lowered.controls.limits, [{ interval: 'ALL_TIME', amount: 4_000 }]);
    assert.deepEqual([(await bal(u.id)).available, (await bal(u.id)).reserved], [6_000, 4_000]);
    assert.equal((await a('POST', `/admin/cards/${card.id}/limits`, { amount: null, reason: 'x2' })).json().error.code, 'invalid_amount');

    const audit = await db.prepare(`SELECT detail_json FROM admin_audit WHERE action = 'card.limits' ORDER BY created_at`).all() as Array<{ detail_json: string }>;
    assert.equal(audit.length, 2);
    assert.equal(JSON.parse(audit[1]!.detail_json).after.allocated, 4_000);

    // Closing settles against the lowered amount: 3000 spent, 1000 back.
    await ok(u.c('POST', `/cards/${card.id}/close`));
    assert.deepEqual([(await bal(u.id)).available, (await bal(u.id)).reserved], [7_000, 0]);
    assert.equal((await a('POST', `/admin/cards/${card.id}/limits`, { amount: 5_000, reason: 'closed' })).json().error.code, 'card_terminal');
  });

  it('changes a wallet card\'s caps without touching the wallet', async () => {
    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const card = await ok(u.c('POST', '/cards', { currency: 'USD', fundingMode: 'WALLET', perTransactionLimit: 1_000 }), 201);
    const a = await admin();
    const capped = await ok(a('POST', `/admin/cards/${card.id}/limits`, { amount: 30_000, perTransactionLimit: 5_000, reason: '提额' }));
    assert.deepEqual(capped.controls.limits, [{ interval: 'ALL_TIME', amount: 30_000 }, { interval: 'PER_TRANSACTION', amount: 5_000 }]);
    assert.equal(capped.allocatedAmount, 0);
    assert.deepEqual([(await bal(u.id)).available, (await bal(u.id)).reserved], [10_000, 0]);
    const uncapped = await ok(a('POST', `/admin/cards/${card.id}/limits`, { amount: null, reason: '去掉上限' }));
    assert.deepEqual(uncapped.controls.limits, [{ interval: 'PER_TRANSACTION', amount: 5_000 }]);
    assert.equal((await a('POST', `/admin/cards/${card.id}/limits`, { perTransactionLimit: null, reason: 'x3' })).json().error.code, 'invalid_limit');
  });
});

describe('deleting cards that failed to issue', () => {
  it('only FAILED cards; hidden from user and admin, ledger kept, audited', async () => {
    const u = await user();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const mock = services.providers.get('mock') as MockAdapter;
    const orig = mock.createCard.bind(mock);
    mock.createCard = async () => { throw new ProviderError({ provider: 'mock', message: 'is_personalized must be true for consumer card', httpStatus: 400, retryable: false }); };
    assert.equal((await u.c('POST', '/cards', { currency: 'USD', amount: 3_000 })).statusCode, 424);
    mock.createCard = orig;
    const live = await ok(u.c('POST', '/cards', { currency: 'USD', amount: 1_000 }), 201);
    const failed = (await ok(u.c('GET', '/cards'))).items.find((c: any) => c.status === 'FAILED');
    assert.ok(failed, 'user sees the failed card before deletion');
    assert.equal((await services.wallet.balances(u.id))[0]!.available, 9_000, 'failed card returned its reserve');

    const a = await admin();
    assert.equal((await u.c('POST', `/admin/cards/${failed.id}/delete`)).statusCode, 403);
    assert.equal((await a('POST', `/admin/cards/${live.id}/delete`)).json().error.code, 'card_not_failed');
    await ok(a('POST', `/admin/cards/${failed.id}/delete`));

    assert.deepEqual((await ok(u.c('GET', '/cards'))).items.map((c: any) => c.id), [live.id]);
    assert.equal((await u.c('GET', `/cards/${failed.id}`)).statusCode, 404);
    assert.deepEqual((await ok(a('GET', '/admin/cards'))).items.map((c: any) => c.id), [live.id]);
    assert.equal((await ok(a('GET', '/admin/overview'))).cards.FAILED, undefined);
    assert.equal((await a('POST', `/admin/cards/${failed.id}/delete`)).statusCode, 404, 'already gone');
    const ledger = await db.prepare('SELECT type FROM ledger_entries WHERE card_id = ? ORDER BY created_at').all(failed.id) as Array<{ type: string }>;
    assert.deepEqual(ledger.map((e) => e.type).sort(), ['CARD_RELEASE', 'CARD_RESERVE']);
    const audit = await db.prepare(`SELECT detail_json FROM admin_audit WHERE action = 'card.delete'`).all() as Array<{ detail_json: string }>;
    assert.equal(audit.length, 1);
    assert.match(JSON.parse(audit[0]!.detail_json).failureReason, /consumer card/);
  });
});

describe('second password (二次密码) for step-up', () => {
  it('is set after a step-up, offered first, and the email code stays available', async () => {
    const u = await user();
    const mails = async () => (await services.mailer.list({ to: u.email, limit: 100 })).filter((m) => m.purpose === 'step_up').length;
    const start = await ok(u.c('POST', '/step-up/start'));
    assert.deepEqual([start.method, start.methods], ['email', ['email']]);

    assert.equal((await u.c('POST', '/2fa/security-password', { password: 'my-pin-2468' })).json().error.code, 'step_up_required');
    const code = /([0-9]{6})/.exec((await lastMail(u.email)).bodyText!)![1];
    await ok(u.c('POST', '/step-up/verify', { code }));
    assert.equal((await u.c('POST', '/2fa/security-password', { password: '123456' })).json().error.code, 'weak_security_password');
    assert.equal((await u.c('POST', '/2fa/security-password', { password: 'passw0rd!' })).json().error.code, 'same_as_login_password');
    assert.equal((await ok(u.c('POST', '/2fa/security-password', { password: 'my-pin-2468' }))).user.securityPasswordEnabled, true);

    // A new session: the second password comes first and no email is sent.
    const c = client();
    await ok(c('POST', '/auth/login', { email: u.email, password: 'passw0rd!' }));
    const before = await mails();
    const s2 = await ok(c('POST', '/step-up/start'));
    assert.deepEqual([s2.method, s2.methods], ['security_password', ['security_password', 'email']]);
    assert.equal(await mails(), before, 'no email for the second password');
    assert.equal((await c('POST', '/step-up/verify', { securityPassword: 'wrong-pin-1357' })).json().error.code, 'invalid_security_password');
    assert.equal((await c('POST', '/step-up/verify', { password: 'passw0rd!' })).json().error.code, 'password_step_up_unavailable');
    await ok(c('POST', '/step-up/verify', { securityPassword: 'my-pin-2468' }));
    assert.equal((await ok(c('GET', '/me'))).elevatedUntil !== null, true);

    // Switching to the email code still works.
    const c3 = client();
    await ok(c3('POST', '/auth/login', { email: u.email, password: 'passw0rd!' }));
    assert.equal((await ok(c3('POST', '/step-up/start', { method: 'email' }))).method, 'email');
    const code3 = /([0-9]{6})/.exec((await lastMail(u.email)).bodyText!)![1];
    await ok(c3('POST', '/step-up/verify', { code: code3, method: 'email' }));
    assert.equal((await ok(c3('POST', '/2fa/security-password/remove'))).user.securityPasswordEnabled, false);
    assert.deepEqual((await ok(c3('POST', '/step-up/start'))).methods, ['email']);
  });
});
