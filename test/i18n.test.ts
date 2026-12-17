// Languages: the user app's dictionaries cover every text it shows, and the server answers in the
// request's language (errors and emails).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { buildServices, type Services } from '../src/app.ts';
import { buildServer } from '../src/http/server.ts';
import { parseLang, translateMessage } from '../src/i18n/index.ts';
import serverEn from '../src/i18n/en.ts';
import serverTw from '../src/i18n/zh-TW.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';
import { testDb } from './db.ts';

const placeholders = (s: string) => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort().join(',');

/** The keys of $t("…") / $h("…") calls in a front-end file. */
function clientKeys(file: string): Set<string> {
  const src = readFileSync(new URL(`../public/assets/${file}`, import.meta.url), 'utf8');
  return new Set([...src.matchAll(/\$[th]\(("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]!) as string));
}

/** A user-app dictionary (plain JS, so loaded by a computed path). */
const clientDict = async (lang: string) => (await import(`../public/assets/i18n/${lang}.js`)).default as Record<string, string>;

function checkDictionary(name: string, dict: Record<string, string>, keys: Set<string>) {
  const missing = [...keys].filter((k) => typeof dict[k] !== 'string');
  assert.deepEqual(missing, [], `${name}: texts without a translation`);
  const stale = Object.keys(dict).filter((k) => !keys.has(k));
  assert.deepEqual(stale, [], `${name}: entries no longer used`);
  for (const k of keys) assert.equal(placeholders(dict[k]!), placeholders(k), `${name}: placeholders of ${JSON.stringify(k)}`);
}

describe('user app dictionaries', () => {
  const keys = new Set([...clientKeys('app.js'), ...clientKeys('lib.js')]);

  it('translate every text into English and Traditional Chinese', async () => {
    assert.ok(keys.size > 500);
    for (const lang of ['en', 'zh-TW']) {
      checkDictionary(lang, await clientDict(lang), keys);
    }
  });

  it('leave no Chinese text untranslated in the English dictionary', async () => {
    const dict = await clientDict('en');
    const chinese = Object.entries(dict).filter(([, v]) => /[㐀-鿿]/.test(v));
    assert.deepEqual(chinese, []);
  });
});

describe('server messages', () => {
  it('have both dictionaries in step', () => {
    checkDictionary('server zh-TW', serverTw, new Set(Object.keys(serverEn)));
    for (const [k, v] of Object.entries(serverEn)) assert.equal(placeholders(v), placeholders(k), k);
  });

  it('cover every tr() call', () => {
    for (const file of ['../src/services/auth.ts']) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      for (const m of src.matchAll(/\btr\('((?:[^'\\]|\\.)*)'/g)) {
        const key = m[1]!.replace(/\\n/g, '\n').replace(/\\'/g, "'");
        assert.ok(key in serverEn, `missing: ${JSON.stringify(key)}`);
      }
    }
  });

  it('pick the language from Accept-Language', () => {
    assert.equal(parseLang('en-US,en;q=0.9'), 'en');
    assert.equal(parseLang('zh-TW'), 'zh-TW');
    assert.equal(parseLang('zh-Hant-HK,zh;q=0.8'), 'zh-TW');
    assert.equal(parseLang('zh-CN,zh;q=0.9,en;q=0.8'), 'zh-CN');
    assert.equal(parseLang('fr-FR,en;q=0.5'), 'en');
    assert.equal(parseLang(undefined), 'zh-CN');
  });

  it('translate finished messages, including the texts filled into them', () => {
    assert.equal(translateMessage('邮箱或密码错误', 'en'), 'Incorrect email or password');
    assert.equal(translateMessage('操作过于频繁，请 3 分钟后再试', 'en'), 'Too many requests. Please try again in 3 min.');
    assert.equal(translateMessage('一次性卡额度不能低于 $5.00', 'en'), "Single-use card amount can't be below $5.00");
    assert.equal(translateMessage('一次性卡额度不能低于 $5.00', 'zh-TW'), '一次性卡額度不能低於 $5.00');
    assert.equal(translateMessage('邮箱或密码错误', 'zh-CN'), '邮箱或密码错误');
    assert.equal(translateMessage('Upstream said no', 'en'), 'Upstream said no');
  });

  it('answer API errors and send emails in the request language', async () => {
    let services!: Services;
    const app = await buildServer({
      apiKey: 'k'.repeat(16),
      logger: false,
      webApp: { cookieSecure: false, devTools: true },
      services: async () => (services = await buildServices(await testDb(), new ProviderRegistry([new MockAdapter()], 'mock'), undefined, { enableDevTools: true, appName: 'Acme' })),
    });
    const post = (url: string, body: unknown, lang: string) => app.inject({
      method: 'POST', url, payload: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'accept-language': lang },
    });

    const bad = await post('/app/api/auth/login', { email: 'nobody@example.com', password: 'wrong-pass1' }, 'en');
    assert.equal(bad.json().error.message, 'Incorrect email or password');
    const badTw = await post('/app/api/auth/login', { email: 'nobody@example.com', password: 'wrong-pass1' }, 'zh-TW');
    assert.equal(badTw.json().error.message, '電子郵件或密碼錯誤');
    const badCn = await post('/app/api/auth/login', { email: 'nobody@example.com', password: 'wrong-pass1' }, 'zh-CN');
    assert.equal(badCn.json().error.message, '邮箱或密码错误');

    const email = `${randomUUID()}@example.com`;
    await post('/app/api/auth/register', { email, password: 'passw0rd!' }, 'en');
    const mail = (await services.mailer.list({ to: email, limit: 1 }))[0]!;
    assert.equal(mail.subject, '[Acme] Verify your email');
    assert.match(mail.bodyText!, /^Hello,\n\nPlease click the link below to verify your email/);
    assert.match(mail.bodyText!, /\/#\/verify-email\?token=/);
    await app.close();
  });
});
