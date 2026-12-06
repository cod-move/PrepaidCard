// In-memory provider for local development and tests. Behaves like a well-mannered upstream:
// idempotent card creation, status transitions, remaining limits that never move.

import { randomUUID } from 'node:crypto';
import type { CardStatus, CardholderStatus, TransactionEvent } from '../../domain/types.ts';
import {
  ProviderError,
  WebhookVerificationError,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type CardIssuingProvider,
  type ListTransactionEventsParams,
  type RemoteAuthHandler,
  type CreateCardInput,
  type CreateCardholderInput,
  type NormalizedEvent,
  type ProviderCard,
  type ProviderCardholder,
  type ProviderRemainingLimits,
  type SensitiveCardDetails,
  type UpdateCardInput,
  type UpdateCardholderInput,
  type WebhookRequest,
} from '../types.ts';

interface MockCard extends ProviderCard {
  input: CreateCardInput;
  pan: string;
}

export interface MockAdapterOptions {
  /** Status new cardholders start in. READY lets you issue cards immediately. */
  initialCardholderStatus?: CardholderStatus;
  webhookSecret?: string;
}

export class MockAdapter implements CardIssuingProvider {
  readonly name: string = 'mock';
  readonly cardholders = new Map<string, ProviderCardholder>();
  readonly cards = new Map<string, MockCard>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly opts: MockAdapterOptions;
  /** Set to make the next N createCard calls fail with a retryable error. */
  failNextCreateCard = 0;
  /** Transaction events "seen by the network", served by listTransactionEvents. */
  readonly transactionEvents: TransactionEvent[] = [];
  readonly remoteAuth: RemoteAuthHandler;

  constructor(opts: MockAdapterOptions = {}) {
    this.opts = opts;
    const secret = opts.webhookSecret;
    // Mock remote auth wire format: body = { requestId, providerCardId, providerTransactionId?, type?,
    // amount, currency, merchant? }, authenticated by x-mock-secret when a secret is configured.
    this.remoteAuth = {
      parseRequest: (req): AuthorizationRequest => {
        if (secret && req.headers['x-mock-secret'] !== secret) throw new WebhookVerificationError('Invalid mock secret');
        const b = JSON.parse(req.rawBody) as {
          requestId: string; providerCardId: string; providerTransactionId?: string; type?: 'AUTHORIZATION' | 'CLEARING';
          amount: number; currency: string; category?: string; merchant?: AuthorizationRequest['merchant'];
        };
        return {
          requestId: b.requestId,
          providerCardId: b.providerCardId,
          providerTransactionId: b.providerTransactionId,
          type: b.type ?? 'AUTHORIZATION',
          category: b.category,
          amounts: [{ currency: b.currency, amount: b.amount }],
          transactionAmount: b.amount,
          transactionCurrency: b.currency,
          merchant: b.merchant,
          occurredAt: new Date().toISOString(),
          raw: b,
        };
      },
      formatResponse: (req: AuthorizationRequest, d: AuthorizationDecision) => ({ requestId: req.requestId, approved: d.approved, reason: d.reason }),
      formatRejection: (reason: string) => ({ approved: false, reason }),
    };
  }

  async createCardholder(_input: CreateCardholderInput): Promise<ProviderCardholder> {
    const status = this.opts.initialCardholderStatus ?? 'READY';
    const ch: ProviderCardholder = { providerId: `mock_ch_${randomUUID()}`, status, rawStatus: status };
    this.cardholders.set(ch.providerId, ch);
    return { ...ch };
  }

  async getCardholder(id: string): Promise<ProviderCardholder> {
    return { ...this.mustCardholder(id) };
  }

  async updateCardholder(id: string, _input: UpdateCardholderInput): Promise<ProviderCardholder> {
    return { ...this.mustCardholder(id) };
  }

  async createCard(input: CreateCardInput): Promise<ProviderCard> {
    if (this.failNextCreateCard > 0) {
      this.failNextCreateCard--;
      throw new ProviderError({ provider: this.name, message: 'Simulated upstream timeout', retryable: true });
    }
    const existing = this.byIdempotencyKey.get(input.idempotencyKey);
    if (existing) return this.view(this.cards.get(existing)!);

    const holder = this.mustCardholder(input.providerCardholderId);
    if (holder.status !== 'READY') {
      throw new ProviderError({ provider: this.name, message: 'Cardholder not READY', httpStatus: 400, code: 'invalid_argument', retryable: false });
    }
    const pan = `4000${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`;
    const card: MockCard = {
      providerId: `mock_card_${randomUUID()}`,
      status: 'ACTIVE',
      rawStatus: 'ACTIVE',
      maskedPan: `${pan.slice(0, 6)}******${pan.slice(-4)}`,
      brand: 'VISA',
      input,
      pan,
    };
    this.cards.set(card.providerId, card);
    this.byIdempotencyKey.set(input.idempotencyKey, card.providerId);
    return this.view(card);
  }

  async getCard(id: string): Promise<ProviderCard> {
    return this.view(this.mustCard(id));
  }

  async updateCard(id: string, input: UpdateCardInput): Promise<ProviderCard> {
    const card = this.mustCard(id);
    if (card.status === 'CLOSED') {
      throw new ProviderError({ provider: this.name, message: 'Card is closed', httpStatus: 400, code: 'invalid_argument', retryable: false });
    }
    if (input.status) {
      card.status = input.status;
      card.rawStatus = input.status;
    }
    if (input.controls) card.input = { ...card.input, controls: input.controls };
    return this.view(card);
  }

  async getSensitiveDetails(id: string): Promise<SensitiveCardDetails> {
    const card = this.mustCard(id);
    return { pan: card.pan, cvv: '123', expiryMonth: 12, expiryYear: new Date().getFullYear() + 3, nameOnCard: 'MOCK CARDHOLDER' };
  }

  async getRemainingLimits(id: string): Promise<ProviderRemainingLimits> {
    const { controls } = this.mustCard(id).input;
    return { currency: controls.currency, limits: controls.limits.map((l) => ({ ...l, remaining: l.amount })) };
  }

  async listTransactionEvents(params: ListTransactionEventsParams): Promise<{ items: TransactionEvent[]; nextCursor?: string }> {
    const PAGE = 2; // tiny pages so pagination is exercised in tests
    const all = this.transactionEvents.filter((e) => e.providerCardId === params.providerCardId && (!params.from || e.occurredAt >= params.from));
    const start = params.cursor ? Number(params.cursor) : 0;
    const items = all.slice(start, start + PAGE);
    return { items, nextCursor: start + PAGE < all.length ? String(start + PAGE) : undefined };
  }

  /**
   * Mock webhook format: {"id","type":"cardholder.status"|"card.status","providerId","status"}
   * authenticated by header x-mock-secret when a secret is configured.
   */
  parseWebhook(req: WebhookRequest): NormalizedEvent {
    if (this.opts.webhookSecret) {
      const given = req.headers['x-mock-secret'];
      if (given !== this.opts.webhookSecret) throw new WebhookVerificationError('Invalid mock webhook secret');
    }
    const body = JSON.parse(req.rawBody) as { id: string; type: string; providerId: string; status: string };
    if (body.type === 'cardholder.status') {
      return { kind: 'cardholder.status', eventId: body.id, providerCardholderId: body.providerId, status: body.status as CardholderStatus, raw: body };
    }
    if (body.type === 'card.transaction_event') {
      const event = (body as unknown as { event: TransactionEvent }).event;
      return { kind: 'card.transaction_event', eventId: body.id, event, raw: body };
    }
    if (body.type === 'card.status') {
      return { kind: 'card.status', eventId: body.id, providerCardId: body.providerId, status: body.status as CardStatus, raw: body };
    }
    return { kind: 'other', eventId: body.id, type: body.type, raw: body };
  }

  // ---- test helpers ----
  setCardholderStatus(id: string, status: CardholderStatus): void {
    const ch = this.mustCardholder(id);
    ch.status = status;
    ch.rawStatus = status;
  }

  private view(c: MockCard): ProviderCard {
    return { providerId: c.providerId, status: c.status, rawStatus: c.rawStatus, maskedPan: c.maskedPan, brand: c.brand };
  }

  private mustCardholder(id: string): ProviderCardholder {
    const ch = this.cardholders.get(id);
    if (!ch) throw new ProviderError({ provider: this.name, message: `No cardholder ${id}`, httpStatus: 404, retryable: false });
    return ch;
  }

  private mustCard(id: string): MockCard {
    const c = this.cards.get(id);
    if (!c) throw new ProviderError({ provider: this.name, message: `No card ${id}`, httpStatus: 404, retryable: false });
    return c;
  }
}
