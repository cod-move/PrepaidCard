// Seeds sample card products / fee rules (directly in the DB) and a demo account with data through the
// running server's web app API (mock provider only).
// Usage: npm run seed   (reads DEMO_EMAIL / DEMO_PASSWORD / PORT / DATABASE_URL from .env)
// Needs a PostgreSQL server (DATABASE_URL): the embedded development database cannot be opened by two processes.

import { databaseUrlFromEnv, openDatabase } from '../src/db/database.ts';
import { FeeService } from '../src/services/fees.ts';

const base = `http://localhost:${process.env.PORT ?? 3000}/app/api`;
const email = process.env.DEMO_EMAIL ?? 'demo@example.com';
const password = process.env.DEMO_PASSWORD;
if (!password) {
  console.error('Set DEMO_PASSWORD in .env first.');
  process.exit(1);
}

// ---------- pricing ----------
const db = await openDatabase(databaseUrlFromEnv());
const fees = new FeeService(db);
if ((await fees.listProducts()).length === 0) {
  const std = await fees.saveProduct({ name: 'Visa 标准卡', description: '订阅、日常线上消费', bin: '485932', sortOrder: 1 });
  const ads = await fees.saveProduct({ name: 'Mastercard 广告卡', description: '广告投放，高额度', bin: '532959', sortOrder: 2 });
  await fees.upsertRule({ kind: 'ISSUE', productId: std.id, currency: 'USD', fixedAmount: 100 });
  await fees.upsertRule({ kind: 'ISSUE', productId: ads.id, currency: 'USD', fixedAmount: 500 });
  await fees.upsertRule({ kind: 'DEPOSIT', currency: 'USD', rateBps: 100 });
  await fees.upsertRule({ kind: 'FX', rateBps: 150 });
  await fees.upsertRule({ kind: 'FX', currency: 'EUR', rateBps: 100 });
  console.log('Created 2 card products and sample fee rules.');
}
const products = await fees.listProducts();
await db.close();

// ---------- demo account ----------
let cookie = '';
async function call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(base + path, {
    method,
    headers: { ...(method === 'GET' ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0]!;
  return { status: res.status, data: (await res.json().catch(() => null)) as T };
}

async function ensureVerified() {
  const me = await call('GET', '/me');
  if (me.data.user.emailVerified) return;
  await call('POST', '/me/resend-verification');
  const mail = (await call('GET', '/dev/outbox')).data.items.find((m: { purpose: string }) => m.purpose === 'verify_email');
  const token = /token=([A-Za-z0-9_-]+)/.exec(mail?.bodyText ?? '')?.[1];
  if (!token || (await call('POST', '/auth/verify-email', { token })).status !== 200) throw new Error('Could not verify the demo email');
}

const reg = await call('POST', '/auth/register', { email, password });
if (reg.status === 409) {
  const login = await call('POST', '/auth/login', { email, password });
  if (login.status !== 200) throw new Error(`Demo account exists but login failed: ${JSON.stringify(login.data)}`);
  await ensureVerified();
  console.log(`Demo account ${email} already exists (email verified) — nothing else to seed.`);
  process.exit(0);
}
if (reg.status !== 201) throw new Error(`Register failed: ${JSON.stringify(reg.data)}`);
await ensureVerified();

await call('POST', '/cardholder', {
  type: 'INDIVIDUAL', email, name: { firstName: 'Demo', lastName: 'User' }, dateOfBirth: '1992-06-18',
  address: { line1: '100 Market St', city: 'San Francisco', state: 'CA', postcode: '94105', country: 'US' }, screeningConsent: true,
});
await call('POST', '/dev/deposit', { currency: 'USD', amount: 500_000 });

const card = async (body: object) => (await call('POST', '/cards', body)).data as { id: string };
const subs = await card({ currency: 'USD', amount: 50_000, nickname: '订阅服务', perTransactionLimit: 10_000, productId: products[0]?.id });
const ads = await card({ currency: 'USD', fundingMode: 'WALLET', perTransactionLimit: 30_000, nickname: '广告投放', productId: products[1]?.id });
await card({ currency: 'USD', amount: 2_000, nickname: '试用一次性', singleUse: true, productId: products[0]?.id });

const sim = (id: string, amount: number, merchantName: string, mcc: string, outcome = 'clear', merchantCurrency = 'USD') =>
  call('POST', `/dev/cards/${id}/simulate`, { amount, merchantName, mcc, outcome, merchantCurrency });
await sim(subs.id, 1_999, 'GitHub', '5734');
await sim(subs.id, 2_000, 'Notion', '5734');
await sim(subs.id, 650, 'Starbucks', '5814', 'refund');
await sim(ads.id, 12_000, 'Google Ads', '7311');
await sim(ads.id, 8_800, 'Meta Ads', '7311', 'pending');
await sim(ads.id, 4_500, 'Uber', '4121', 'reverse');
await sim(ads.id, 3_200, 'Booking.com', '4722', 'clear', 'EUR');

console.log(`Seeded demo account ${email} with 3 cards and sample transactions.`);
