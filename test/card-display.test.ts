// Non-personalized cards by default, platform-level real-name verification (KYC), and the secure-iframe card details flow.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServices, type Services } from '../src/app.ts';
import { testDb } from './db.ts';
import { buildServer } from '../src/http/server.ts';
import { AirwallexAdapter } from '../src/providers/airwallex/adapter.ts';
import { MockAdapter } from '../src/providers/mock/adapter.ts';
import { ProviderRegistry } from '../src/providers/registry.ts';
import { ProviderError, type CardIssuingProvider, type IdentityDocumentImage } from '../src/providers/types.ts';

let app: FastifyInstance;
let services: Services;
let mock: MockAdapter;

async function setup(secureFrame: boolean, initialCardholderStatus?: 'PENDING', cardholderPolicy?: 'AUTO' | 'DELEGATE' | 'INDIVIDUAL') {
  const db = await testDb();
  mock = new MockAdapter({ secureFrame, initialCardholderStatus, cardholderPolicy });
  app = await buildServer({
    apiKey: 'k'.repeat(16),
    logger: false,
    webApp: { cookieSecure: false, devTools: true },
    services: async () => (services = await buildServices(db, new ProviderRegistry([mock], 'mock'), undefined, { enableDevTools: true })),
  });
}

beforeEach(() => setup(true));

function client() {
  let cookie = '';
  return async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await app.inject({
      method, url: url.startsWith('/dev/mock-pci') || url.startsWith('/admin/api') ? url : `/app/api${url}`,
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

async function signedUp(): Promise<{ c: Client; email: string }> {
  const c = client();
  const email = `${randomUUID()}@example.com`;
  assert.equal((await c('POST', '/auth/register', { email, password: 'passw0rd!' })).statusCode, 201);
  const token = /token=([A-Za-z0-9_-]+)/.exec((await lastMail(email)).bodyText!)![1];
  assert.equal((await c('POST', '/auth/verify-email', { token })).statusCode, 200);
  return { c, email };
}

async function stepUp(c: Client, email: string) {
  await c('POST', '/step-up/start');
  const code = /([0-9]{6})/.exec((await lastMail(email)).bodyText!)![1];
  assert.equal((await c('POST', '/step-up/verify', { code })).statusCode, 200);
}

// Smallest byte strings that sniff as images; content is irrelevant to the platform.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]).toString('base64');

const kycBody = (over: Record<string, unknown> = {}) => ({
  name: { firstName: 'San', lastName: 'Zhang' }, dateOfBirth: '1990-02-03', nationality: 'US',
  address: { line1: '1 Main St', city: 'NYC', state: 'NY', postcode: '10001', country: 'US' },
  identification: { type: 'ID_CARD', number: 'X1234567', country: 'US', expiryDate: '2099-01-01' },
  documents: [{ kind: 'ID_FRONT', data: JPEG }, { kind: 'ID_BACK', data: PNG }, { kind: 'SELFIE', data: JPEG }],
  screeningConsent: true,
  ...over,
});

const personalizedOf = async (cardId: string) => {
  const card = await services.cards.get(cardId);
  return mock.cards.get(card.providerCardId!)!.input.personalized;
};

async function adminClient() {
  const u = await signedUp();
  const id = (await services.db.prepare('SELECT id FROM users WHERE email = ?').get(u.email) as { id: string }).id;
  await services.users.setRole(id, 'admin');
  return u.c;
}

describe('non-personalized by default, platform-level real-name verification', () => {
  it('issues without KYC; approved platform KYC upgrades the upstream cardholder and personalizes later cards', async () => {
    const { c } = await signedUp();
    assert.equal((await c('GET', '/me')).json().cardholder, null);
    assert.equal((await c('GET', '/me')).json().kyc.status, 'NONE');
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });

    const first = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal(first.status, 'ACTIVE');
    const ch = (await c('GET', '/me')).json().cardholder;
    assert.equal(ch.type, 'DELEGATE');
    assert.equal(await personalizedOf(first.id), false);

    const sub = await c('POST', '/kyc', kycBody());
    assert.equal(sub.statusCode, 201, sub.body);
    assert.equal(sub.json().status, 'PENDING');
    assert.equal((await c('POST', '/kyc', kycBody())).json().error.code, 'kyc_pending');
    // Pending review changes nothing upstream.
    assert.equal((await services.cardholders.get(ch.id)).type, 'DELEGATE');

    const a = await adminClient();
    const list = (await a('GET', '/admin/api/kyc?status=PENDING')).json();
    assert.equal(list.total, 1);
    const detail = (await a('GET', `/admin/api/kyc/${list.items[0].id}`)).json();
    assert.equal(detail.identity.identification.number, 'X1234567');
    assert.deepEqual(detail.documents.map((d: { kind: string }) => d.kind), ['ID_FRONT', 'ID_BACK', 'SELFIE']);
    const img = await a('GET', `/admin/api/kyc/${list.items[0].id}/documents/${detail.documents[1].id}`);
    assert.equal(img.headers['content-type'], 'image/png');
    assert.equal(img.headers['cache-control'], 'no-store');
    assert.equal(img.rawPayload.toString('base64'), PNG);

    const approved = (await a('POST', `/admin/api/kyc/${list.items[0].id}/approve`)).json();
    assert.equal(approved.submission.status, 'APPROVED');
    assert.equal(approved.sync.length, 1);
    assert.equal(approved.sync[0].error, undefined);
    assert.equal(approved.sync[0].cardholder.type, 'INDIVIDUAL', 'same upstream cardholder upgraded');
    assert.equal(approved.sync[0].cardholder.id, ch.id);
    assert.equal((await c('GET', '/me')).json().kyc.status, 'APPROVED');
    assert.equal((await c('POST', '/kyc', kycBody())).json().error.code, 'already_verified');
    assert.equal((await a('POST', `/admin/api/kyc/${list.items[0].id}/reject`, { reason: 'late' })).json().error.code, 'kyc_not_pending');

    const second = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal(await personalizedOf(second.id), true);
    assert.equal(await personalizedOf(first.id), false, 'existing cards keep their form');
  });

  it('products can require approved real-name verification', async () => {
    const strict = await services.fees.saveProduct({ name: '实名卡', provider: 'mock', requireKyc: true });
    const open = await services.fees.saveProduct({ name: '普通卡', provider: 'mock' });
    assert.equal(strict.requireKyc, true);
    assert.equal(open.requireKyc, false);
    // Editing without the field keeps it.
    assert.equal((await services.fees.saveProduct({ id: strict.id, name: '实名卡 2', provider: 'mock' })).requireKyc, true);

    const { c } = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const pricing = (await c('GET', '/pricing?currency=USD')).json();
    assert.equal(pricing.products.find((p: { id: string }) => p.id === strict.id).requireKyc, true);
    const issue = (productId: string) => c('POST', '/cards', { currency: 'USD', amount: 1_000, productId });
    const denied = await issue(strict.id);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.code, 'kyc_required');
    assert.equal((await issue(open.id)).statusCode, 201, 'other products stay open');

    // Pending review is not enough.
    assert.equal((await c('POST', '/kyc', kycBody())).statusCode, 201);
    assert.equal((await issue(strict.id)).json().error.code, 'kyc_required');

    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    assert.equal((await a('POST', `/admin/api/kyc/${id}/approve`)).statusCode, 200);
    assert.equal((await issue(strict.id)).statusCode, 201);
  });

  it('verified before any card: the first cardholder is created INDIVIDUAL from the platform identity', async () => {
    const { c } = await signedUp();
    await c('POST', '/kyc', kycBody({ identification: { type: 'PASSPORT', number: 'E7654321', country: 'US', expiryDate: '2099-01-01' }, documents: [{ kind: 'ID_FRONT', data: JPEG }, { kind: 'SELFIE', data: JPEG }] }));
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    const sent: unknown[] = [];
    const orig = mock.createCardholder.bind(mock);
    mock.createCardholder = async (input) => { sent.push(input); return orig(input); };
    // Approval sends the identity to the issuer at once, so its own check starts before any card.
    const sync = (await a('POST', `/admin/api/kyc/${id}/approve`)).json().sync;
    assert.equal(sync.length, 1);
    assert.equal(sync[0].cardholder.type, 'INDIVIDUAL');
    assert.equal((await c('GET', '/me')).json().kyc.issuer.status, 'READY');
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const card = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal((await c('GET', '/me')).json().cardholder.type, 'INDIVIDUAL');
    assert.equal(await personalizedOf(card.id), true);
    const input = sent[0] as { type: string; identification: { number: string; frontFileId?: string } };
    assert.equal(input.type, 'INDIVIDUAL');
    assert.equal(input.identification.number, 'E7654321');
  });

  it('platform approval is followed by the issuer\'s own check, incl. a liveness link', async () => {
    await setup(true, 'PENDING');
    const { c } = await signedUp();
    await c('POST', '/kyc', kycBody());
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    const ch = (await a('POST', `/admin/api/kyc/${id}/approve`)).json().sync[0].cardholder;
    assert.equal(ch.status, 'PENDING');
    let kyc = (await c('GET', '/me')).json().kyc;
    assert.equal(kyc.status, 'APPROVED');
    assert.equal(kyc.issuer.status, 'REVIEW', 'not verified until the issuer says so');

    mock.cardholderRequests.set(ch.providerCardholderId, [{
      id: 'rfi_1', status: 'ACTION_REQUIRED', expiresAt: '2099-01-01T00:00:00Z',
      questions: [
        { id: 'q1', key: 'LIVENESS', title: '活体检测', liveness: { status: 'NOT_STARTED', url: 'https://example.com/liveness/abc' }, answered: false },
        { id: 'q2', key: 'PROOF_OF_ADDRESS', title: '地址证明', answered: false },
      ],
    }]);
    kyc = (await c('POST', '/cardholder/refresh')).json().kyc;
    assert.equal(kyc.issuer.status, 'ACTION_REQUIRED');
    assert.equal(kyc.issuer.liveness.url, 'https://example.com/liveness/abc');
    assert.deepEqual(kyc.issuer.questions, ['地址证明']);
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    assert.equal((await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).statusCode, 409, 'no card before the issuer is done');

    mock.cardholderRequests.delete(ch.providerCardholderId);
    mock.setCardholderStatus(ch.providerCardholderId, 'READY');
    assert.equal((await c('POST', '/cardholder/refresh')).json().kyc.issuer.status, 'READY');
    assert.equal((await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).statusCode, 201);
  });

  it('rejection is shown to the user, who can resubmit', async () => {
    const { c } = await signedUp();
    await c('POST', '/kyc', kycBody());
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    assert.equal((await a('POST', `/admin/api/kyc/${id}/reject`, {})).statusCode, 400, 'reason required');
    await a('POST', `/admin/api/kyc/${id}/reject`, { reason: '照片模糊' });
    const st = (await c('GET', '/kyc')).json();
    assert.deepEqual([st.status, st.rejectReason], ['REJECTED', '照片模糊']);
    assert.equal((await c('POST', '/kyc', kycBody())).statusCode, 201);
  });

  it('stores the state as a code where the issuer needs one, and as typed elsewhere', async () => {
    const { c } = await signedUp();
    const addr = (over: Record<string, unknown>) => ({ address: { line1: '1 Main St', city: 'X', postcode: '10001', country: 'US', ...over } });
    assert.equal((await c('POST', '/kyc', kycBody(addr({ state: undefined })))).json().error.code, 'invalid_state');
    assert.equal((await c('POST', '/kyc', kycBody(addr({ state: 'Atlantis' })))).json().error.code, 'invalid_state');
    assert.equal((await c('POST', '/kyc', kycBody(addr({ state: 'new york' })))).statusCode, 201);
    const sub = (await services.kyc.latest((await c('GET', '/me')).json().user.id))!;
    assert.equal((await services.kyc.identity(sub.id)).address.state, 'NY');
    // Drop-down lists only for the US and Canada; other countries type the state.
    assert.deepEqual(Object.keys((await c('GET', '/regions')).json().states).sort(), ['CA', 'US']);

    const other = await signedUp();
    assert.equal((await other.c('POST', '/kyc', kycBody({ address: { line1: '1 Rd', city: 'HK', state: '九龙', postcode: '000000', country: 'HK' } }))).statusCode, 201);
    const sub2 = (await services.kyc.latest((await other.c('GET', '/me')).json().user.id))!;
    assert.equal((await services.kyc.identity(sub2.id)).address.state, '九龙', 'kept as typed');

    // Australia types the state, but the issuer needs the code: names and codes resolve, anything else is refused.
    const au = await signedUp();
    const auBody = (state?: string) => kycBody({ address: { line1: '1 George St', city: 'Sydney', postcode: '2000', country: 'AU', ...(state ? { state } : {}) } });
    const bad = (await au.c('POST', '/kyc', auBody('Sydney State'))).json().error;
    assert.equal(bad.code, 'invalid_state');
    assert.match(bad.message, /NSW/);
    assert.equal((await au.c('POST', '/kyc', auBody())).json().error.code, 'invalid_state');
    assert.equal((await au.c('POST', '/kyc', auBody('new south wales'))).statusCode, 201);
    const sub3 = (await services.kyc.latest((await au.c('GET', '/me')).json().user.id))!;
    assert.equal((await services.kyc.identity(sub3.id)).address.state, 'NSW');

    // No state at all is fine where the issuer needs none.
    const jp = await signedUp();
    assert.equal((await jp.c('POST', '/kyc', kycBody({ address: { line1: '1-1 Chiyoda', city: 'Tokyo', state: '  ', postcode: '100-0001', country: 'JP' } }))).statusCode, 201);
    const sub4 = (await services.kyc.latest((await jp.c('GET', '/me')).json().user.id))!;
    assert.equal((await services.kyc.identity(sub4.id)).address.state, undefined);
  });

  it('validates identity and documents', async () => {
    const { c } = await signedUp();
    const code = async (b: unknown) => (await c('POST', '/kyc', b)).json().error.code;
    assert.equal((await c('POST', '/kyc', kycBody({ screeningConsent: false }))).statusCode, 400);
    assert.equal(await code(kycBody({ documents: [{ kind: 'ID_FRONT', data: JPEG }, { kind: 'SELFIE', data: JPEG }] })), 'kyc_documents_missing', 'ID card needs the back');
    assert.equal(await code(kycBody({ documents: [{ kind: 'ID_FRONT', data: Buffer.from('<svg/>').toString('base64') }, { kind: 'ID_BACK', data: JPEG }, { kind: 'SELFIE', data: JPEG }] })), 'kyc_document_type');
    assert.equal(await code(kycBody({ identification: { type: 'ID_CARD', number: 'X1', country: 'US', expiryDate: '2001-01-01' } })), 'validation_error');
    assert.equal(await code(kycBody({ identification: { type: 'ID_CARD', number: 'X1234', country: 'US', expiryDate: '2001-01-01' } })), 'kyc_document_expired');
  });

  it('keeps identity and images encrypted at rest, and non-admins out', async () => {
    const { c } = await signedUp();
    await c('POST', '/kyc', kycBody());
    const row = await services.db.prepare('SELECT identity_sealed FROM kyc_submissions').get() as { identity_sealed: string };
    assert.ok(!row.identity_sealed.includes('X1234567'));
    const doc = await services.db.prepare('SELECT data_sealed FROM kyc_documents LIMIT 1').get() as { data_sealed: Uint8Array };
    assert.ok(!Buffer.from(doc.data_sealed).toString('base64').includes(JPEG.slice(0, 8)));
    assert.equal((await c('GET', '/admin/api/kyc')).statusCode, 403);
  });

  it('records a per-channel sync failure without failing the approval; admin can retry', async () => {
    const { c } = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    await c('POST', '/kyc', kycBody());
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    const orig = mock.updateCardholder.bind(mock);
    mock.updateCardholder = async () => { throw new ProviderError({ provider: 'mock', message: 'upstream down', retryable: true }); };
    const r = (await a('POST', `/admin/api/kyc/${id}/approve`)).json();
    assert.equal(r.submission.status, 'APPROVED');
    assert.match(r.sync[0].error, /upstream down/);
    assert.match((await c('GET', '/me')).json().cardholder.syncError, /upstream down/);
    mock.updateCardholder = orig;
    const userId = r.submission.userId;
    const retry = (await a('POST', `/admin/api/users/${userId}/kyc-sync`)).json();
    assert.equal(retry.sync[0].cardholder.type, 'INDIVIDUAL');
    assert.equal(retry.sync[0].cardholder.syncError, null);
  });

  it('admin re-send: creates the cardholder approval could not, and retries an incomplete real-name one', async () => {
    const { c } = await signedUp();
    await c('POST', '/kyc', kycBody());
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    const userId = (await services.kyc.get(id)).userId;
    assert.equal((await a('POST', `/admin/api/users/${userId}/kyc-sync`)).json().error.code, 'kyc_not_approved');

    // Approval could not create the cardholder (issuer down): nothing upstream yet.
    const create = mock.createCardholder.bind(mock);
    mock.createCardholder = async () => { throw new ProviderError({ provider: 'mock', message: 'upstream down', retryable: true }); };
    const r = (await a('POST', `/admin/api/kyc/${id}/approve`)).json();
    assert.match(r.sync[0].error, /upstream down/);
    assert.equal((await services.cardholders.listByUser(userId)).length, 0);
    mock.createCardholder = create;

    const resent = (await a('POST', `/admin/api/users/${userId}/kyc-sync`)).json();
    assert.equal(resent.sync.length, 1);
    assert.equal(resent.sync[0].cardholder.type, 'INDIVIDUAL');
    const holder = resent.sync[0].cardholder;

    // The issuer asks for more (INCOMPLETE): re-sending pushes the identity to that real-name cardholder again.
    await services.db.prepare("UPDATE cardholders SET status = 'INCOMPLETE' WHERE id = ?").run(holder.id);
    const sent: unknown[] = [];
    const update = mock.updateCardholder.bind(mock);
    mock.updateCardholder = async (pid, input) => { sent.push(input); return update(pid, input); };
    const again = (await a('POST', `/admin/api/users/${userId}/kyc-sync`)).json();
    mock.updateCardholder = update;
    assert.equal(sent.length, 1);
    assert.equal(again.sync[0].cardholder.id, holder.id);
    assert.equal(again.sync[0].error, undefined);

    // A READY real-name cardholder has nothing to re-send.
    await services.db.prepare("UPDATE cardholders SET status = 'READY' WHERE id = ?").run(holder.id);
    assert.deepEqual((await a('POST', `/admin/api/users/${userId}/kyc-sync`)).json().sync, []);
  });

  it('uploads the ID images to channels that take them, and sends their file ids with the identity', async () => {
    const uploads: IdentityDocumentImage[] = [];
    const issuer: CardIssuingProvider = mock;
    issuer.uploadIdentityDocument = async (img) => { uploads.push(img); return `file_${img.side.toLowerCase()}`; };
    const created: unknown[] = [];
    const create = mock.createCardholder.bind(mock);
    mock.createCardholder = async (input) => { created.push(input); return create(input); };
    const updated: unknown[] = [];
    const update = mock.updateCardholder.bind(mock);
    mock.updateCardholder = async (pid, input) => { updated.push(input); return update(pid, input); };
    const a = await adminClient();
    const approve = async (c: Awaited<ReturnType<typeof signedUp>>['c']) => {
      await c('POST', '/kyc', kycBody());
      const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
      return (await a('POST', `/admin/api/kyc/${id}/approve`)).json();
    };

    // No cardholder yet: approval creates the real-name one with the images.
    const fresh = await signedUp();
    assert.equal((await approve(fresh.c)).sync[0].error, undefined);
    assert.deepEqual(uploads.map((u) => [u.side, u.mime, u.data.toString('base64')]), [['FRONT', 'image/jpeg', JPEG], ['BACK', 'image/png', PNG]]);
    const ident = (created[0] as { identification: Record<string, unknown> }).identification;
    assert.equal(ident.frontFileId, 'file_front');
    assert.equal(ident.backFileId, 'file_back');
    assert.equal(ident.number, 'X1234567');

    // A non-personalized cardholder already: the upgrade carries them too.
    const holder = await signedUp();
    await holder.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    await holder.c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    uploads.length = 0;
    await approve(holder.c);
    assert.equal(uploads.length, 2);
    assert.equal((updated[0] as { identification: Record<string, unknown> }).identification.frontFileId, 'file_front');

    // A failed upload fails that channel's sync (recorded, can be resent), not the approval.
    issuer.uploadIdentityDocument = async () => { throw new ProviderError({ provider: 'mock', message: 'file service down', retryable: true }); };
    const third = await signedUp();
    const r = await approve(third.c);
    assert.equal(r.submission.status, 'APPROVED');
    assert.match(r.sync[0].error, /file service down/);
  });

  it('real-name users never get another non-personalized card: issue waits for the upgrade, read upstream', async () => {
    const { c } = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const first = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal(await personalizedOf(first.id), false);
    await c('POST', '/kyc', kycBody());
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;

    // The upstream accepts the upgrade but keeps the cardholder DELEGATE while it reviews.
    const orig = mock.updateCardholder.bind(mock);
    mock.updateCardholder = async (chId) => ({ ...mock.cardholders.get(chId)! });
    await a('POST', `/admin/api/kyc/${id}/approve`);
    const pending = await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    assert.equal(pending.statusCode, 409);
    assert.equal(pending.json().error.code, 'cardholder_upgrading');
    mock.updateCardholder = orig;

    // Approved upstream, but no webhook reached us: issuing reads the upstream state and goes personalized.
    const ch = (await c('GET', '/me')).json().cardholder;
    mock.cardholders.get((await services.cardholders.get(ch.id)).providerCardholderId)!.type = 'INDIVIDUAL';
    const second = await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    assert.equal(second.statusCode, 201, second.body);
    assert.equal(await personalizedOf(second.json().id), true);
    assert.equal((await services.cardholders.get(ch.id)).type, 'INDIVIDUAL');
  });

  it('an admin can revoke an approval with bad data; the user resubmits and the new identity is synced', async () => {
    const { c } = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    await c('POST', '/kyc', kycBody({ address: { line1: '1 Main St', city: 'NYC', state: 'NY', postcode: 'bad', country: 'US' } }));
    const admin = await signedUp();
    const adminId = (await services.db.prepare('SELECT id FROM users WHERE email = ?').get(admin.email) as { id: string }).id;
    await services.users.setRole(adminId, 'admin');
    const a = admin.c;
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;

    const orig = mock.updateCardholder.bind(mock);
    mock.updateCardholder = async () => { throw new ProviderError({ provider: 'mock', message: 'Must be a valid postcode', retryable: false }); };
    await a('POST', `/admin/api/kyc/${id}/approve`);
    assert.equal((await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json().error.code, 'cardholder_upgrade_failed');
    mock.updateCardholder = orig;

    // Revoking needs step-up and an approved submission.
    assert.equal((await a('POST', `/admin/api/kyc/${id}/revoke`, { reason: '邮编格式不正确' })).statusCode, 403);
    await stepUp(a, admin.email);
    const revoked = await a('POST', `/admin/api/kyc/${id}/revoke`, { reason: '邮编格式不正确' });
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal(revoked.json().submission.status, 'REVOKED');
    assert.equal((await a('POST', `/admin/api/kyc/${id}/revoke`, { reason: '再次撤销' })).json().error.code, 'kyc_not_approved');

    const me = (await c('GET', '/me')).json();
    assert.deepEqual([me.kyc.status, me.kyc.rejectReason], ['REVOKED', '邮编格式不正确']);
    assert.equal(me.cardholder.syncError, null, 'the failed sync is cleared');
    // Back to non-personalized cards until the new data is approved.
    const plain = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal(await personalizedOf(plain.id), false);

    assert.equal((await c('POST', '/kyc', kycBody())).statusCode, 201);
    const id2 = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    const approved = (await a('POST', `/admin/api/kyc/${id2}/approve`)).json();
    assert.equal(approved.sync[0].cardholder.type, 'INDIVIDUAL');
    const card = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal(await personalizedOf(card.id), true);
  });

  it('a cardholder still PENDING locally is re-read upstream before issuing (no webhook needed)', async () => {
    const { c } = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    const ch = await services.cardholders.get((await c('GET', '/me')).json().cardholder.id);
    const upstream = mock.cardholders.get(ch.providerCardholderId)!;

    // Upstream still reviewing: issuing is refused with the not-ready error.
    await services.db.prepare(`UPDATE cardholders SET status = 'PENDING' WHERE id = ?`).run(ch.id);
    upstream.status = 'PENDING';
    assert.equal((await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json().error.code, 'cardholder_not_ready');

    // Upstream became READY but no webhook arrived: issuing picks it up.
    upstream.status = 'READY';
    const ok = await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal((await services.cardholders.get(ch.id)).status, 'READY');

    // Admins can pull the status by hand too.
    await services.db.prepare(`UPDATE cardholders SET status = 'PENDING' WHERE id = ?`).run(ch.id);
    const a = await adminClient();
    const r = await a('POST', `/admin/api/cardholders/${ch.id}/refresh`);
    assert.equal(r.json().cardholder.status, 'READY');
  });

  it('issuing retries a failed identity sync before giving up', async () => {
    const { c } = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    await c('POST', '/kyc', kycBody());
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    const orig = mock.updateCardholder.bind(mock);
    mock.updateCardholder = async () => { throw new ProviderError({ provider: 'mock', message: 'upstream down', retryable: true }); };
    await a('POST', `/admin/api/kyc/${id}/approve`);
    const failed = await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    assert.equal(failed.json().error.code, 'cardholder_upgrade_failed');
    mock.updateCardholder = orig;
    const ok = await c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(await personalizedOf(ok.json().id), true);
  });
});

describe('channel cardholder policy', () => {
  async function approvedUser() {
    const u = await signedUp();
    assert.equal((await u.c('POST', '/kyc', kycBody())).statusCode, 201);
    const a = await adminClient();
    const id = (await a('GET', '/admin/api/kyc?status=PENDING')).json().items[0].id;
    const approved = (await a('POST', `/admin/api/kyc/${id}/approve`)).json();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    return { ...u, sync: approved.sync as unknown[] };
  }

  it('DELEGATE: real-name users still get non-personalized cards, and no identity goes upstream', async () => {
    await setup(true, undefined, 'DELEGATE');
    const plain = await signedUp();
    await plain.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    assert.equal((await plain.c('POST', '/cards', { currency: 'USD', amount: 1_000 })).statusCode, 201);
    assert.equal((await plain.c('GET', '/me')).json().cardholder.type, 'DELEGATE');

    const { c, sync } = await approvedUser();
    assert.equal(sync.length, 0, 'approval creates nothing on a DELEGATE-only channel');
    assert.equal((await c('GET', '/me')).json().kyc.issuer.status, 'NOT_REQUIRED');
    const card = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal((await c('GET', '/me')).json().cardholder.type, 'DELEGATE');
    assert.equal(await personalizedOf(card.id), false);
    // A later re-sync leaves the DELEGATE alone.
    const id = (await services.db.prepare('SELECT user_id FROM cardholders WHERE id = ?').get((await c('GET', '/me')).json().cardholder.id) as { user_id: string }).user_id;
    assert.deepEqual(await services.cardholders.syncIdentity(id), []);
  });

  it('INDIVIDUAL: platform KYC is required before the first card', async () => {
    await setup(true, undefined, 'INDIVIDUAL');
    const plain = await signedUp();
    await plain.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    assert.equal((await plain.c('GET', '/pricing?currency=USD')).json().defaults.requireKyc, true);
    const denied = await plain.c('POST', '/cards', { currency: 'USD', amount: 1_000 });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.code, 'kyc_required');
    assert.equal((await plain.c('GET', '/me')).json().cardholder, null, 'no DELEGATE created');

    const { c, sync } = await approvedUser();
    assert.equal(sync.length, 1);
    const card = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    assert.equal((await c('GET', '/me')).json().cardholder.type, 'INDIVIDUAL');
    assert.equal(await personalizedOf(card.id), true);
  });

  it('is part of an admin Airwallex channel config', async () => {
    const ch = await services.channels.create({ name: 'awx-two', type: 'airwallex', displayName: 'AWX', config: { clientId: 'c', apiKey: 'k', webhookSecret: 'w', cardholderPolicy: 'INDIVIDUAL' } });
    assert.equal(ch.cardholderPolicy, 'INDIVIDUAL');
    assert.equal(ch.config?.cardholderPolicy, 'INDIVIDUAL');
    assert.equal(services.cardholders.policyOf('awx-two'), 'INDIVIDUAL');
    assert.equal((await services.channels.get('mock')).cardholderPolicy, 'AUTO');
    assert.equal((await services.channels.update('awx-two', { config: { clientId: 'c' } })).cardholderPolicy, 'AUTO', 'defaults to AUTO');
  });

  it('CONSUMER programs only issue personalized cards, so their channels are INDIVIDUAL-only', async () => {
    const ch = await services.channels.create({ name: 'awx-consumer', type: 'airwallex', displayName: 'AWX', config: { clientId: 'c', apiKey: 'k', webhookSecret: 'w', programPurpose: 'CONSUMER' } });
    assert.equal(ch.config?.cardholderPolicy, 'AUTO', 'stored as chosen');
    assert.equal(ch.cardholderPolicy, 'INDIVIDUAL', 'but enforced as INDIVIDUAL');
    assert.equal(services.cardholders.policyOf('awx-consumer'), 'INDIVIDUAL');
    await assert.rejects(
      () => services.channels.update('awx-consumer', { config: { clientId: 'c', programPurpose: 'CONSUMER', cardholderPolicy: 'DELEGATE' } }),
      /CONSUMER/,
    );
    // The env channel is built the same way.
    assert.equal(new AirwallexAdapter({ baseUrl: 'https://x', clientId: 'c', apiKey: 'k', webhookSecret: 'w', programPurpose: 'CONSUMER', cardholderPolicy: 'DELEGATE' }).cardholderPolicy, 'INDIVIDUAL');
  });
});

describe('issuing webhooks', () => {
  it('reissue updates the masked number; transaction activity pulls events for that card', async () => {
    const { c } = await signedUp();
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const card = (await c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    const providerId = (await services.cards.get(card.id)).providerCardId!;
    const hook = (body: object) => services.webhooks.handle('mock', { rawBody: JSON.stringify(body), headers: {} });

    assert.equal(await hook({ id: 'r1', type: 'card.reissued', providerId, maskedPan: '************9999' }), 'processed');
    assert.equal((await services.cards.get(card.id)).maskedPan, '************9999');

    const synced: string[] = [];
    services.transactions.syncCard = async (id) => { synced.push(id); return { fetched: 0, applied: 0 }; };
    assert.equal(await hook({ id: 'a1', type: 'card.activity', providerId }), 'processed');
    assert.equal(await hook({ id: 'a1', type: 'card.activity', providerId }), 'duplicate');
    assert.equal(await hook({ id: 'a2', type: 'card.activity', providerId: 'unknown' }), 'ignored');
    assert.deepEqual(synced, [card.id]);
  });
});

describe('secure iframe card details', () => {
  async function withCard() {
    const u = await signedUp();
    await u.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const card = (await u.c('POST', '/cards', { currency: 'USD', amount: 1_000 })).json();
    await stepUp(u.c, u.email);
    return { ...u, card };
  }

  it('returns a one-minute iframe URL instead of the PAN, redeemable once', async () => {
    const { c, card } = await withCard();
    const res = await c('GET', `/cards/${card.id}/sensitive`);
    assert.equal(res.headers['cache-control'], 'no-store');
    const d = res.json();
    assert.equal(d.mode, 'iframe');
    assert.equal(d.pan, undefined);
    assert.equal(d.cvv, undefined);
    const providerCardId = (await services.cards.get(card.id)).providerCardId!;
    assert.equal(d.messagePrefix, `${providerCardId}:details:`);
    assert.ok(Date.parse(d.expiresAt) > Date.now());

    const url = new URL(d.url, 'http://localhost');
    const { token } = JSON.parse(decodeURIComponent(url.hash.slice(1)));
    const cardParam = url.searchParams.get('card');
    const redeem = await c('POST', '/dev/mock-pci/details', { token, card: cardParam });
    assert.equal(redeem.statusCode, 200);
    assert.match(redeem.json().pan, /^[0-9]{16}$/);
    assert.equal((await c('POST', '/dev/mock-pci/details', { token, card: cardParam })).statusCode, 401, 'one use');
  });

  it('allows the frame in CSP and lets only our app frame the mock page', async () => {
    const page = await app.inject({ method: 'GET', url: '/' });
    assert.match(String(page.headers['content-security-policy']), /frame-src 'self'/);
    assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
    const frame = await app.inject({ method: 'GET', url: '/dev/mock-pci.html' });
    assert.equal(frame.statusCode, 200);
    assert.match(String(frame.headers['content-security-policy']), /frame-ancestors 'self'/);
    assert.equal(frame.headers['x-frame-options'], 'SAMEORIGIN');
  });

  it('falls back to direct details when the channel has no hosted display', async () => {
    await setup(false);
    const { c, card } = await withCard();
    const d = (await c('GET', `/cards/${card.id}/sensitive`)).json();
    assert.equal(d.mode, 'direct');
    assert.match(d.pan, /^[0-9]{16}$/);
    assert.doesNotMatch(String((await app.inject({ method: 'GET', url: '/' })).headers['content-security-policy']), /frame-src/);
  });

  it('hides the mock page when dev tools are off', async () => {
    const db = await testDb();
    const prod = await buildServer({
      apiKey: 'k'.repeat(16), logger: false,
      webApp: { cookieSecure: true, devTools: false },
      services: () => buildServices(db, new ProviderRegistry([new MockAdapter()], 'mock')),
    });
    assert.equal((await prod.inject({ method: 'GET', url: '/dev/mock-pci.html' })).statusCode, 404);
  });
});

describe('Airwallex secure iframe', () => {
  function airwallex(cardDetails?: 'iframe' | 'api') {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith('/authentication/login')) return Response.json({ token: 'bearer', expires_at: new Date(Date.now() + 1800_000).toISOString() });
      if (url.endsWith('/issuing/pantokens/create')) return Response.json({ token: 'pan-token', expires_at: '2030-03-22T00:29:34.558+0000' });
      return Response.json({ card_number: '4111111111111111', cvv: '123', expiry_month: 1, expiry_year: 2030 });
    }) as typeof fetch;
    const a = new AirwallexAdapter({ baseUrl: 'https://api.sandbox.airwallex.com', clientId: 'c', apiKey: 'k', webhookSecret: 's', fetchImpl, cardDetails });
    return { a, calls };
  }

  it('creates a PAN token and builds the iframe URL; raw details are disabled', async () => {
    const { a, calls } = airwallex();
    assert.deepEqual(a.frameOrigins, ['https://airwallex.com']);
    const f = await a.createCardDetailsFrame!('card-1', { lang: 'zh' });
    assert.deepEqual(calls.at(-1), { url: 'https://api.sandbox.airwallex.com/api/v1/issuing/pantokens/create', body: { card_id: 'card-1' } });
    const url = new URL(f.url);
    assert.equal(url.origin + url.pathname, 'https://airwallex.com/issuing/pci/v2/card-1/details');
    const hash = JSON.parse(decodeURIComponent(url.hash.slice(1)));
    assert.deepEqual(Object.keys(hash).sort(), ['langKey', 'rules', 'token']);
    assert.equal(hash.token, 'pan-token');
    assert.equal(hash.langKey, 'zh');
    assert.equal(f.messagePrefix, 'card-1:details:');
    assert.equal(f.expiresAt, '2030-03-22T00:29:34.558Z');
    await assert.rejects(a.getSensitiveDetails('card-1'), (e: unknown) => e instanceof ProviderError && e.code === 'pan_api_disabled');
  });

  it("drops an unsupported language and, in 'api' mode, serves raw details without a frame", async () => {
    const { a } = airwallex();
    const hash = JSON.parse(decodeURIComponent(new URL((await a.createCardDetailsFrame!('c', { lang: 'xx' })).url).hash.slice(1)));
    assert.equal(hash.langKey, undefined);
    const api = airwallex('api').a;
    assert.equal(api.createCardDetailsFrame, undefined);
    assert.equal((await api.getSensitiveDetails('c')).pan, '4111111111111111');
  });
});

describe('admin import of a card opened at the issuer directly', () => {
  /** A cardholder and card created straight at the issuer, as if by hand in its dashboard. */
  async function issuerCard(opts: { limit?: number | null; spent?: number; cardholder?: string } = {}) {
    const holder = opts.cardholder ?? (await mock.createCardholder({ type: 'DELEGATE', email: 'manual@example.com' })).providerId;
    const limits = opts.limit === null ? [] : [{ interval: 'ALL_TIME' as const, amount: opts.limit ?? 5_000 }];
    const card = await mock.createCard({
      idempotencyKey: randomUUID(), providerCardholderId: holder, formFactor: 'VIRTUAL', personalized: false, createdBy: 'Manual',
      controls: { currency: 'USD', limits }, nickname: 'Manual card',
    });
    if (opts.spent) mock.spent.set(card.providerId, opts.spent);
    return { holder, cardId: card.providerId };
  }
  async function admin() {
    const a = await signedUp();
    const id = (await services.db.prepare('SELECT id FROM users WHERE email = ?').get(a.email) as { id: string }).id;
    await services.users.setRole(id, 'admin');
    await stepUp(a.c, a.email);
    return a.c;
  }
  const userIdOf = async (c: Client) => (await c('GET', '/me')).json().user.id as string;
  const usd = async (userId: string) => services.wallet.balance(userId, 'USD');

  it('previews, imports as a prefunded card taking only the unspent part, and settles like any card', async () => {
    const a = await admin();
    const { c } = await signedUp();
    const userId = await userIdOf(c);
    await c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    const { cardId } = await issuerCard({ limit: 5_000, spent: 1_000 });
    const url = `/admin/api/users/${userId}/cards/import`;

    const { preview } = (await a('POST', url, { channel: 'mock', providerCardId: cardId, preview: true })).json();
    assert.equal(preview.limit, 5_000);
    assert.equal(preview.remaining, 4_000);
    assert.equal(preview.spentBefore, 1_000);
    assert.equal(preview.newCardholder, true);
    assert.equal((await usd(userId)).available, 10_000, 'preview moves nothing');

    const r = (await a('POST', url, { channel: 'mock', providerCardId: cardId, nickname: 'Ads' })).json();
    assert.equal(r.card.fundingMode, 'PREFUNDED');
    assert.equal(r.card.allocatedAmount, 5_000);
    assert.equal(r.card.nickname, 'Ads');
    assert.deepEqual(await usd(userId).then((b) => [b.available, b.reserved]), [6_000, 5_000]);
    const mine = (await c('GET', '/cards')).json().items;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].id, r.card.id);
    assert.equal((await services.cardholders.listByUser(userId))[0]!.providerCardholderId, mock.cards.get(cardId)!.input.providerCardholderId);

    // Once only.
    assert.equal((await a('POST', url, { channel: 'mock', providerCardId: cardId })).json().error.code, 'card_already_imported');

    // Top-up raises the upstream limit on top of what was spent before; then 500 is spent and the card closed.
    assert.equal((await c('POST', `/cards/${r.card.id}/top-up`, { amount: 1_000 })).statusCode, 200);
    assert.equal(mock.cards.get(cardId)!.input.controls.limits.find((l) => l.interval === 'ALL_TIME')!.amount, 6_000);
    mock.spent.set(cardId, 1_500);
    await stepUp(c, (await c('GET', '/me')).json().user.email);
    assert.equal((await c('POST', `/cards/${r.card.id}/close`)).statusCode, 200);
    // Paid in: 4,000 + 1,000. Back: 6,000 − 1,500 = 4,500. Net cost: the 500 spent after the import.
    assert.deepEqual(await usd(userId).then((b) => [b.available, b.reserved]), [9_500, 0]);
  });

  it('refuses cards it cannot manage or that belong to someone else, and needs the funds', async () => {
    const a = await admin();
    const one = await signedUp();
    const oneId = await userIdOf(one.c);
    const two = await signedUp();
    const twoId = await userIdOf(two.c);
    const post = (userId: string, providerCardId: string) => a('POST', `/admin/api/users/${userId}/cards/import`, { channel: 'mock', providerCardId });

    // No total limit: nothing to treat as the card's funds.
    assert.equal((await post(oneId, (await issuerCard({ limit: null })).cardId)).json().error.code, 'card_no_total_limit');
    // Not enough in the wallet.
    const first = await issuerCard({ limit: 3_000 });
    assert.equal((await post(oneId, first.cardId)).statusCode, 402);
    assert.equal((await services.cardholders.listByUser(oneId)).length, 0, 'nothing adopted on failure');
    await one.c('POST', '/dev/deposit', { currency: 'USD', amount: 10_000 });
    assert.equal((await post(oneId, first.cardId)).statusCode, 200);
    // Another card of the same cardholder goes to the same user only.
    const sibling = await issuerCard({ limit: 1_000, cardholder: first.holder });
    assert.equal((await post(twoId, sibling.cardId)).json().error.code, 'cardholder_other_user');
    // A card of a different cardholder than the one the user already has on this channel.
    assert.equal((await post(oneId, (await issuerCard({ limit: 1_000 })).cardId)).json().error.code, 'cardholder_mismatch');
    // Closed at the issuer.
    const closed = await issuerCard({ limit: 1_000, cardholder: first.holder });
    await mock.updateCard(closed.cardId, { status: 'CLOSED' });
    assert.equal((await post(oneId, closed.cardId)).json().error.code, 'card_closed');
    // Importing moves money: it needs a fresh second check.
    const fresh = await signedUp();
    const freshId = (await services.db.prepare('SELECT id FROM users WHERE email = ?').get(fresh.email) as { id: string }).id;
    await services.users.setRole(freshId, 'admin');
    assert.equal((await fresh.c('POST', `/admin/api/users/${oneId}/cards/import`, { channel: 'mock', providerCardId: sibling.cardId })).statusCode, 403);
  });
});
