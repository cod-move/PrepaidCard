// Site name and icon set in the admin console.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices, type Services } from '../src/app.ts';
import { buildServer } from '../src/http/server.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';
import { sniffIcon } from '../src/services/branding.ts';
import { senderOf } from '../src/services/mailer.ts';
import { testDb } from './db.ts';

let app: FastifyInstance;
let services: Services;

beforeEach(async () => {
  const db = await testDb();
  app = await buildServer({
    apiKey: 'k'.repeat(16),
    logger: false,
    webApp: { cookieSecure: false, devTools: true },
    services: async () => (services = await buildServices(db, new ProviderRegistry([new MockAdapter()], 'mock'), undefined, { enableDevTools: true, appName: 'EnvName' })),
  });
});

function client() {
  let cookie = '';
  return async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await app.inject({
      method, url,
      headers: { ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      payload: method === 'POST' ? JSON.stringify(payload ?? {}) : undefined,
    });
    const set = res.headers['set-cookie'];
    if (set) cookie = String(set).split(';')[0]!;
    return res;
  };
}
const lastMail = async (to: string) => (await services.mailer.list({ to, limit: 1 }))[0]!;

async function admin() {
  const c = client();
  const email = `${randomUUID()}@example.com`;
  const res = await c('POST', '/app/api/auth/register', { email, password: 'passw0rd!' });
  const token = /token=([A-Za-z0-9_-]+)/.exec((await lastMail(email)).bodyText!)![1];
  await c('POST', '/app/api/auth/verify-email', { token });
  await services.users.setRole(res.json().user.id, 'admin');
  return { c, email, elevate: async () => {
    await c('POST', '/app/api/step-up/start');
    await c('POST', '/app/api/step-up/verify', { code: /([0-9]{6})/.exec((await lastMail(email)).bodyText!)![1] });
  } };
}

// 1×1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

describe('site name and icon', () => {
  it('signs emails with the site name, keeping the configured address', () => {
    assert.deepEqual(senderOf('TGP <no-reply@example.com>', '卡多多'), { name: '卡多多', address: 'no-reply@example.com' });
    assert.deepEqual(senderOf('no-reply@example.com', 'Acme'), { name: 'Acme', address: 'no-reply@example.com' });
    assert.equal(senderOf('TGP <no-reply@example.com>', ''), 'TGP <no-reply@example.com>');
    assert.equal(senderOf('not an address', 'Acme'), 'not an address');
  });

  it('recognises icon formats by content', () => {
    assert.equal(sniffIcon(PNG), 'image/png');
    assert.equal(sniffIcon(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
    assert.equal(sniffIcon(Buffer.from([0, 0, 1, 0, 1, 0])), 'image/x-icon');
    assert.equal(sniffIcon(Buffer.from('<html><script>alert(1)</script></html>')), undefined);
  });

  it('defaults to APP_NAME and the built-in icon', async () => {
    const page = (await app.inject({ url: '/' })).body;
    assert.match(page, /<title>EnvName · 虚拟卡<\/title>/);
    assert.match(page, /<link rel="icon" href="\/v\/[0-9a-f]+\/assets\/favicon.svg">/);
    assert.match(page, /<meta name="site-icon" content="">/);
    assert.equal((await app.inject({ url: '/site-icon' })).statusCode, 200);
  });

  it('admins set the name and icon; pages, emails and the icon URL follow', async () => {
    const a = await admin();
    const save = (body: unknown) => a.c('POST', '/admin/api/settings/branding', body);
    assert.equal((await save({ siteName: '卡多多' })).statusCode, 403, 'needs a fresh step-up');
    await a.elevate();
    assert.equal((await save({ siteName: 'x', icon: Buffer.from('<html></html>').toString('base64') })).json().error.code, 'invalid_icon');
    assert.equal((await save({ siteName: 'x', icon: Buffer.alloc(300 * 1024, 1).toString('base64') })).statusCode, 400);
    const r = await save({ siteName: '卡多多 <b>', icon: PNG.toString('base64') });
    assert.equal(r.statusCode, 200, r.body);
    const b = r.json().branding;
    assert.deepEqual([b.name, b.hasIcon, b.iconMime, b.iconSize], ['卡多多 <b>', true, 'image/png', PNG.length]);
    assert.match(b.iconUrl, /^\/site-icon\?v=[0-9a-f]{12}$/);

    for (const [url, rest] of [['/', ' · 虚拟卡'], ['/admin/', ' · 管理后台']] as const) {
      const page = (await app.inject({ url })).body;
      assert.ok(page.includes(`<title>卡多多 &#60;b&#62;${rest}</title>`), page.slice(0, 400));
      assert.ok(page.includes(`<link rel="icon" href="${b.iconUrl}">`));
      assert.ok(page.includes(`<meta name="site-icon" content="${b.iconUrl}">`));
    }
    const icon = await app.inject({ url: b.iconUrl });
    assert.equal(icon.headers['content-type'], 'image/png');
    assert.match(String(icon.headers['content-security-policy']), /sandbox/);
    assert.deepEqual(icon.rawPayload, PNG);

    // The name is used in emails from now on.
    const other = `${randomUUID()}@example.com`;
    await client()('POST', '/app/api/auth/register', { email: other, password: 'passw0rd!' });
    assert.equal((await lastMail(other)).subject, '【卡多多 <b>】请验证你的邮箱');

    // Keep the icon when only the name changes; then remove it and clear the name.
    assert.equal((await save({ siteName: '新名字' })).json().branding.hasIcon, true);
    const cleared = (await save({ siteName: '', icon: null })).json().branding;
    assert.deepEqual([cleared.name, cleared.hasIcon, cleared.iconUrl], ['EnvName', false, '/assets/favicon.svg']);
    const audit = (await a.c('GET', '/admin/api/audit?limit=5')).json();
    const items = (audit.items ?? audit) as Array<{ action: string; detail?: unknown; detailJson?: string }>;
    assert.ok(items.some((x) => x.action === 'settings.branding'));
    assert.ok(!JSON.stringify(items).includes(PNG.toString('base64')), 'the icon itself is not in the audit log');
  });
});
