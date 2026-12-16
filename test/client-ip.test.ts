// The client IP recorded in logs: taken from X-Forwarded-For only through trusted proxies.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices, type Services } from '../src/app.ts';
import { parseCidrs, trustedProxies } from '../src/http/clientIp.ts';
import { buildServer } from '../src/http/server.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';
import { testDb } from './db.ts';

describe('trusted proxies', () => {
  const trust = trustedProxies({ extra: parseCidrs('203.0.113.0/24, 2001:db8::1') });
  it('trusts this machine, private networks, Cloudflare and extra ranges', () => {
    for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '172.18.0.1', '10.1.2.3', '192.168.1.9', 'fd00::5', '162.158.1.1', '2606:4700::6810:1', '203.0.113.50', '2001:db8::1']) {
      assert.equal(trust(a), true, a);
    }
  });
  it('does not trust public addresses or garbage', () => {
    for (const a of ['8.8.8.8', '1.2.3.4', '2001:db8::2', '172.32.0.1', 'unknown', '']) assert.equal(trust(a), false, a);
    assert.equal(trustedProxies({ cloudflare: false })('162.158.1.1'), false);
  });
  it('rejects bad ranges', () => {
    assert.throws(() => parseCidrs('10.0.0.0/33'));
    assert.throws(() => parseCidrs('example.com'));
    assert.deepEqual(parseCidrs(' 1.2.3.4 ,10.0.0.0/8 '), ['1.2.3.4/32', '10.0.0.0/8']);
  });
});

describe('client IP in requests', () => {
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
    app.get('/ip-probe', async (req) => ({ ip: req.ip }));
  });
  const ipOf = async (remoteAddress: string, xff?: string) =>
    (await app.inject({ url: '/ip-probe', remoteAddress, headers: xff ? { 'x-forwarded-for': xff } : {} })).json().ip as string;

  it('uses the address Nginx saw, not what the client claims', async () => {
    // Direct connection from the internet: headers are ignored.
    assert.equal(await ipOf('198.51.100.7', '1.1.1.1'), '198.51.100.7');
    // Through Nginx on this machine.
    assert.equal(await ipOf('127.0.0.1', '198.51.100.7'), '198.51.100.7');
    // The client sent its own X-Forwarded-For; Nginx appended the real address.
    assert.equal(await ipOf('127.0.0.1', '1.1.1.1, 198.51.100.7'), '198.51.100.7');
    // Cloudflare → Nginx → Docker: client, Cloudflare edge, then the Docker gateway connects.
    assert.equal(await ipOf('172.18.0.1', '198.51.100.7, 162.158.90.12'), '198.51.100.7');
    // Someone faking a Cloudflare hop while connecting to Nginx directly.
    assert.equal(await ipOf('127.0.0.1', '1.1.1.1, 162.158.90.12, 198.51.100.66'), '198.51.100.66');
  });

  it('records the real IP in the admin audit log', async () => {
    let cookie = '';
    const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
      const res = await app.inject({
        method, url, remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.23', ...(cookie ? { cookie } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
        payload: payload ? JSON.stringify(payload) : undefined,
      });
      const set = res.headers['set-cookie'];
      if (set) cookie = String(set).split(';')[0]!;
      return res;
    };
    const lastMail = async (to: string) => (await services.mailer.list({ to, limit: 1 }))[0]!;
    const email = `${randomUUID()}@example.com`;
    const reg = await call('POST', '/app/api/auth/register', { email, password: 'passw0rd!' });
    await call('POST', '/app/api/auth/verify-email', { token: /token=([A-Za-z0-9_-]+)/.exec((await lastMail(email)).bodyText!)![1] });
    await services.users.setRole(reg.json().user.id, 'admin');
    await call('POST', '/app/api/step-up/start', {});
    await call('POST', '/app/api/step-up/verify', { code: /([0-9]{6})/.exec((await lastMail(email)).bodyText!)![1] });
    assert.equal((await call('POST', '/admin/api/settings/branding', { siteName: 'IP 测试' })).statusCode, 200);
    const audit = (await call('GET', '/admin/api/audit?limit=5')).json();
    const entry = ((audit.items ?? audit) as Array<{ action: string; ip: string | null }>).find((x) => x.action === 'settings.branding');
    assert.equal(entry?.ip, '198.51.100.23');
  });
});
