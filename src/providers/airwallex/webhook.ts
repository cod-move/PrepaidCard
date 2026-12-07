// Airwallex webhook verification + normalization.
// Signature (docs: developer-tools/webhooks/listen-for-webhook-events): hex(HMAC-SHA256(secret,
// x-timestamp + rawBody)) compared with x-signature; x-timestamp is in milliseconds. Delivery is
// at-least-once and unordered: dedupe on payload.id (WebhookService) and keep terminal states sticky.
//
// Issuing events (docs: .../listen-for-webhook-events/issuing) and how they are handled:
//   issuing.cardholder.{incomplete,pending,ready,disabled,deleted}   → cardholder.status
//   issuing.card.{pending,failed,active,inactive,blocked,lost,stolen,closed,expired}, .modified → card.status
//   issuing.reissue.succeeded                                         → card.reissued
//   issuing.card_transaction_event.{success,failed,enriched}          → card.transaction_event
//   issuing.card_transaction.*, issuing.card_transaction_lifecycle.*,
//   issuing.transaction.{succeeded,failed} (legacy)                   → card.activity (pull events via API)
//   issuing.card.low_remaining_transaction_limit, issuing.transaction_dispute.* → stored, not acted on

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
/** Transaction-related events whose payload is not a card_transaction_event: treat as "pull this card's events". */
const ACTIVITY_PREFIXES = ['issuing.card_transaction.', 'issuing.card_transaction_lifecycle.', 'issuing.transaction.', TX_EVENT_PREFIX];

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
    // type flips DELEGATE → INDIVIDUAL when a real-name upgrade is approved.
    const chType = str('type');
    const holderType = chType === 'INDIVIDUAL' || chType === 'DELEGATE' ? chType : undefined;
    if (id && rawStatus) {
      return { kind: 'cardholder.status', eventId, providerCardholderId: id, status: mapCardholderStatus(rawStatus), ...(holderType ? { type: holderType } : {}), raw: payload };
    }
  }

  if (type.startsWith(CARD_PREFIX)) {
    const id = str('card_id');
    const suffix = type.slice(CARD_PREFIX.length);
    // Status events carry the state in their name; issuing.card.modified relies on the body.
    // Only status events and .modified carry a status; e.g. .low_remaining_transaction_limit does not.
    const rawStatus = CARD_STATUS_EVENTS.has(suffix) ? suffix.toUpperCase() : suffix === 'modified' ? str('card_status') : undefined;
    if (id && rawStatus) return { kind: 'card.status', eventId, providerCardId: id, status: mapCardStatus(rawStatus), raw: payload };
  }

  // issuing.card_transaction_event.{success,failed,enriched}: body assumed to be the event object
  // (same schema as GET /card_transaction_events/{id}); verify against real sandbox deliveries.
  if (type.startsWith(TX_EVENT_PREFIX) && str('id') && str('card_id') && str('card_transaction_id')) {
    const event = fromTransactionEvent(obj as unknown as AwxCardTransactionEvent);
    if (type === `${TX_EVENT_PREFIX}failed`) event.result = 'DECLINED';
    return { kind: 'card.transaction_event', eventId, event, raw: payload };
  }

  if (type === 'issuing.reissue.succeeded' && str('card_id')) {
    return { kind: 'card.reissued', eventId, providerCardId: str('card_id')!, maskedPan: str('new_masked_card_number'), raw: payload };
  }

  if (ACTIVITY_PREFIXES.some((p) => type.startsWith(p)) && str('card_id')) {
    return { kind: 'card.activity', eventId, providerCardId: str('card_id')!, type, raw: payload };
  }

  return { kind: 'other', eventId, type, raw: payload };
}
