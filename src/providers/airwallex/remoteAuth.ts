// Airwallex Remote Authorization (real-time auth).
// Docs: /docs/issuing/card-controls/remote-authorization/* ("Respond to authorization requests").
//
// - Airwallex POSTs JSON to the configured HTTPS url and waits at most 2.5s (connection included).
// - Auth: x-nonce = "<epoch ms>.<random>", x-signature = base64(HMAC-SHA256(shared_secret, x-nonce)).
//   The body itself is NOT signed.
// - Response must be HTTP 200 with { card_transaction_event_id (v2) | transaction_id (v1),
//   response_status: AUTHORIZED | DECLINED, status_reason }. Anything else ⇒ configured default_action.
//   Set default_action = DECLINED in the issuing config (Airwallex defaults to AUTHORIZED = fail-open).

import { createHmac, timingSafeEqual } from 'node:crypto';
import { toMinor } from '../../domain/money.ts';
import {
  WebhookVerificationError,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type RemoteAuthHandler,
  type WebhookRequest,
} from '../types.ts';

export interface AirwallexRemoteAuthOptions {
  sharedSecret: string;
  /** Max age of x-nonce timestamp. Docs leave this to us. */
  toleranceMs?: number;
  now?: () => number;
}

interface AwxRemoteAuthPayload {
  version?: number;
  account_id?: string;
  card_id: string;
  // v2
  card_transaction_event_id?: string;
  card_transaction_id?: string;
  card_transaction_lifecycle_id?: string;
  transaction_category?: string;
  // v1
  transaction_id?: string;
  transaction_type: string;
  transaction_date?: string;
  transaction_amount: number;
  transaction_currency: string;
  billing_order?: Array<{ currency: string; amount: number }>;
  merchant?: { id?: string; name?: string; city?: string; country?: string; category_code?: string };
}

export function signRemoteAuthNonce(secret: string, nonce: string): string {
  return createHmac('sha256', secret).update(nonce).digest('base64');
}

function header(h: WebhookRequest['headers'], name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

export class AirwallexRemoteAuth implements RemoteAuthHandler {
  private readonly secret: string;
  private readonly toleranceMs: number;
  private readonly now: () => number;
  /** Remembers which payload version a request came in as, so we echo the right id field. */
  private readonly versions = new WeakMap<AuthorizationRequest, number>();

  constructor(opts: AirwallexRemoteAuthOptions) {
    this.secret = opts.sharedSecret;
    this.toleranceMs = opts.toleranceMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  verify(req: WebhookRequest): void {
    const nonce = header(req.headers, 'x-nonce');
    const signature = header(req.headers, 'x-signature');
    if (!nonce || !signature) throw new WebhookVerificationError('Missing x-nonce or x-signature header');

    const expected = Buffer.from(signRemoteAuthNonce(this.secret, nonce), 'base64');
    const given = Buffer.from(signature, 'base64');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      throw new WebhookVerificationError('Invalid remote auth signature');
    }
    const ts = Number(nonce.split('.')[0]);
    if (!Number.isFinite(ts) || Math.abs(this.now() - ts) > this.toleranceMs) {
      throw new WebhookVerificationError('Remote auth nonce timestamp outside tolerance');
    }
  }

  parseRequest(req: WebhookRequest): AuthorizationRequest {
    this.verify(req);
    let p: AwxRemoteAuthPayload;
    try {
      p = JSON.parse(req.rawBody) as AwxRemoteAuthPayload;
    } catch {
      throw new WebhookVerificationError('Remote auth body is not valid JSON');
    }
    const version = p.version ?? (p.card_transaction_event_id ? 2 : 1);
    const requestId = version >= 2 ? p.card_transaction_event_id : p.transaction_id;
    if (!requestId || !p.card_id) throw new WebhookVerificationError('Remote auth payload missing id or card_id');

    const amounts = (p.billing_order ?? []).map((b) => ({ currency: b.currency.toUpperCase(), amount: toMinor(Math.abs(b.amount), b.currency) }));
    const txCurrency = p.transaction_currency.toUpperCase();
    const parsed: AuthorizationRequest = {
      requestId,
      providerCardId: p.card_id,
      providerTransactionId: p.card_transaction_id ?? p.transaction_id,
      lifecycleId: p.card_transaction_lifecycle_id,
      type: p.transaction_type === 'CLEARING' ? 'CLEARING' : 'AUTHORIZATION',
      category: p.transaction_category,
      amounts,
      transactionAmount: toMinor(Math.abs(p.transaction_amount), txCurrency),
      transactionCurrency: txCurrency,
      merchant: p.merchant
        ? { name: p.merchant.name?.trim(), categoryCode: p.merchant.category_code, city: p.merchant.city?.trim(), country: p.merchant.country }
        : undefined,
      occurredAt: normalizeDate(p.transaction_date) ?? new Date(this.now()).toISOString(),
      raw: p,
    };
    this.versions.set(parsed, version);
    return parsed;
  }

  formatResponse(req: AuthorizationRequest, decision: AuthorizationDecision): unknown {
    const idField = (this.versions.get(req) ?? 2) >= 2 ? 'card_transaction_event_id' : 'transaction_id';
    return {
      [idField]: req.requestId,
      response_status: decision.approved ? 'AUTHORIZED' : 'DECLINED',
      status_reason: decision.reason,
    };
  }

  formatRejection(reason: string): unknown {
    return { response_status: 'DECLINED', status_reason: reason };
  }
}

/** Airwallex sends e.g. "2025-07-15T01:48:27.787+0000" — make it ISO-8601 parseable everywhere. */
export function normalizeDate(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const fixed = s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const t = Date.parse(fixed);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}
