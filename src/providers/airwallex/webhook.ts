// Airwallex webhook verification + normalization.
// Signature: hex(HMAC-SHA256(secret, x-timestamp + rawBody)), compared with the x-signature header.
// Verify this scheme against your account's webhook docs before going live.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { CARDHOLDER_STATUSES } from '../../domain/types.ts';
import { WebhookVerificationError, type NormalizedEvent, type WebhookRequest } from '../types.ts';
import { fromTransactionEvent, mapCardStatus, mapCardholderStatus, type AwxCardTransactionEvent } from './mapper.ts';

const DEFAULT_TOLERANCE_MS = 5 * 60_000;

function header(h: WebhookRequest['headers'], name: string): string | undefined {
  const v = h[name] ?? h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

export function signAirwallexWebhook(secret: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', secret).update(timestamp + rawBody).digest('hex');
}

export function verifyAirwallexWebhook(
  req: WebhookRequest,
  secret: string,
  opts: { now?: number; toleranceMs?: number } = {},
): void {
  const timestamp = header(req.headers, 'x-timestamp');
  const signature = header(req.headers, 'x-signature');
  if (!timestamp || !signature) throw new WebhookVerificationError('Missing x-timestamp or x-signature header');

  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) throw new WebhookVerificationError('Invalid x-timestamp');
  const tsMs = tsNum < 1e12 ? tsNum * 1000 : tsNum; // accept seconds or milliseconds
  const now = opts.now ?? Date.now();
  if (Math.abs(now - tsMs) > (opts.toleranceMs ?? DEFAULT_TOLERANCE_MS)) {
    throw new WebhookVerificationError('Webhook timestamp outside tolerance (possible replay)');
  }

  const expected = Buffer.from(signAirwallexWebhook(secret, timestamp, req.rawBody), 'hex');
  const given = Buffer.from(signature, 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new WebhookVerificationError('Invalid webhook signature');
  }
}

interface AwxWebhookPayload {
  id?: string;
  name?: string;
  data?: { object?: Record<string, unknown> } & Record<string, unknown>;
}

const CARDHOLDER_PREFIX = 'issuing.cardholder.';
const CARD_PREFIX = 'issuing.card.';
const TX_EVENT_PREFIX = 'issuing.card_transaction_event.';
const CARD_STATUS_EVENTS = new Set(['pending', 'failed', 'active', 'inactive', 'blocked', 'closed', 'expired', 'lost', 'stolen']);

export function normalizeAirwallexEvent(rawBody: string): NormalizedEvent {
  let payload: AwxWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as AwxWebhookPayload;
  } catch {
    throw new WebhookVerificationError('Webhook body is not valid JSON');
  }
  const type = payload.name ?? 'unknown';
  const eventId = payload.id;
  if (!eventId) throw new WebhookVerificationError('Webhook payload has no id');

  // Some events nest the resource under data.object, others put it directly in data.
  const obj = (payload.data?.object ?? payload.data ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof obj[k] === 'string' ? (obj[k] as string) : undefined);

  if (type.startsWith(CARDHOLDER_PREFIX)) {
    const id = str('cardholder_id');
    const suffix = type.slice(CARDHOLDER_PREFIX.length).toUpperCase();
    // The event name is authoritative; fall back to the body for non-status events.
    const rawStatus = (CARDHOLDER_STATUSES as readonly string[]).includes(suffix) ? suffix : str('status');
    if (id && rawStatus) return { kind: 'cardholder.status', eventId, providerCardholderId: id, status: mapCardholderStatus(rawStatus), raw: payload };
  }

  if (type.startsWith(CARD_PREFIX)) {
    const id = str('card_id');
    const suffix = type.slice(CARD_PREFIX.length);
    // Status events carry the state in their name; issuing.card.modified relies on the body.
    const rawStatus = CARD_STATUS_EVENTS.has(suffix) ? suffix.toUpperCase() : str('card_status');
    if (id && rawStatus) return { kind: 'card.status', eventId, providerCardId: id, status: mapCardStatus(rawStatus), raw: payload };
  }

  // issuing.card_transaction_event.{success,failed,enriched}: body assumed to be the event object
  // (same schema as GET /card_transaction_events/{id}); verify against real sandbox deliveries.
  if (type.startsWith(TX_EVENT_PREFIX) && str('id') && str('card_id') && str('card_transaction_id')) {
    const event = fromTransactionEvent(obj as unknown as AwxCardTransactionEvent);
    if (type === `${TX_EVENT_PREFIX}failed`) event.result = 'DECLINED';
    return { kind: 'card.transaction_event', eventId, event, raw: payload };
  }

  return { kind: 'other', eventId, type, raw: payload };
}
