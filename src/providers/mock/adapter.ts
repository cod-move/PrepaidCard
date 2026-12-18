// In-memory provider for local development and tests. Behaves like a well-mannered upstream:
// idempotent card creation, status transitions, remaining limits that never move.

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CardStatus, CardholderStatus, TransactionEvent } from '../../domain/types.ts';
import {
  ProviderError,
  WebhookVerificationError,
  type AuthorizationDecision,
  type CardDetailsFrame,
  type AuthorizationRequest,
  type CardIssuingProvider,
  type ListTransactionEventsParams,
  type RemoteAuthHandler,
  type CreateCardInput,
  type CreateCardholderInput,
  type NormalizedEvent,
  type ProviderCard,
  type ProviderCardholder,
  type IssuerRequest,
  type ProviderRemainingLimits,
  type SensitiveCardDetails,
  type UpdateCardInput,
  type UpdateCardholderInput,
  type WebhookRequest,
  type CardholderPolicy,
} from '../types.ts';

interface MockCard extends ProviderCard {
  input: CreateCardInput;
  pan: string;
}

export interface MockAdapterOptions {
  /** Channel name (default 'mock'); several mock channels can run side by side. */
  name?: string;
  /** Status new cardholders start in. READY lets you issue cards immediately. */
  initialCardholderStatus?: CardholderStatus;
  webhookSecret?: string;
  /** Local dev: keep issuer state (cardholders, cards, spend) in this JSON file so it survives restarts. */
  persistPath?: string;
  /**
   * Local dev: imitate an upstream-hosted secure iframe (served by this app at /dev/mock-pci.html),
   * so the web app's iframe flow can be exercised without Airwallex.
   */
  secureFrame?: boolean;
  /** Cardholder type for this channel's users (default AUTO). */
  cardholderPolicy?: CardholderPolicy;
}

const FRAME_TOKEN_TTL_MS = 60_000;

export class MockAdapter implements CardIssuingProvider {
  readonly name: string;
  readonly cardholders = new Map<string, ProviderCardholder>();
  readonly cards = new Map<string, MockCard>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly opts: MockAdapterOptions;
  /** Set to make the next N createCard calls fail with a retryable error. */
  failNextCreateCard = 0;
  /** Transaction events "seen by the network", served by listTransactionEvents. */
  readonly transactionEvents: TransactionEvent[] = [];
  /** Amount spent per card, so remaining limits move like a real issuer's. */
  readonly spent = new Map<string, number>();
  readonly remoteAuth: RemoteAuthHandler;
  readonly supportsSingleUse = true;
  readonly cardholderPolicy: CardholderPolicy;
  readonly createCardDetailsFrame?: (id: string, opts: { lang?: string }) => Promise<CardDetailsFrame>;
  readonly frameOrigins?: readonly string[];
  private readonly frameTokens = new Map<string, { cardId: string; expiresAt: number }>();

  constructor(opts: MockAdapterOptions = {}) {
    this.opts = opts;
    this.name = opts.name ?? 'mock';
    this.cardholderPolicy = opts.cardholderPolicy ?? 'AUTO';
    this.load();
    if (opts.secureFrame) {
      this.frameOrigins = ["'self'"];
      this.createCardDetailsFrame = async (id) => {
        this.mustCard(id);
        const token = randomBytes(24).toString('base64url');
        const expiresAt = Date.now() + FRAME_TOKEN_TTL_MS;
        this.frameTokens.set(token, { cardId: id, expiresAt });
        const hash = encodeURIComponent(JSON.stringify({ token }));
        return {
          url: `/dev/mock-pci.html?card=${encodeURIComponent(id)}#${hash}`,
          messagePrefix: `${id}:details:`,
          expiresAt: new Date(expiresAt).toISOString(),
        };
      };
    }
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

  async createCardholder(input: CreateCardholderInput): Promise<ProviderCardholder> {
    // A DELEGATE needs no identity check, so it is usable at once.
    const status = input.type === 'DELEGATE' ? 'READY' : (this.opts.initialCardholderStatus ?? 'READY');
    const ch: ProviderCardholder = { providerId: `mock_ch_${randomUUID()}`, status, rawStatus: status, type: input.type };
    this.cardholders.set(ch.providerId, ch);
    this.save();
    return { ...ch };
  }

  /** Issuer requests per cardholder (tests set them; none by default). */
  readonly cardholderRequests = new Map<string, IssuerRequest[]>();

  async listCardholderRequests(id: string): Promise<IssuerRequest[]> {
    return this.cardholderRequests.get(id) ?? [];
  }

  async getCardholder(id: string): Promise<ProviderCardholder> {
    return { ...this.mustCardholder(id) };
  }

  async updateCardholder(id: string, input: UpdateCardholderInput): Promise<ProviderCardholder> {
    const ch = this.mustCardholder(id);
    // Upgrades are approved at once here (Airwallex: "generally near instantaneous").
    if (input.type === 'INDIVIDUAL' && ch.type !== 'INDIVIDUAL') {
      ch.type = 'INDIVIDUAL';
      this.save();
    }
    return { ...ch };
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
    // Honour the requested BIN like a real issuer would; brand follows the first digit.
    const prefix = input.bin ?? '4000';
    const pan = `${prefix}${String(Math.floor(Math.random() * 1e16)).padStart(16, '0')}`.slice(0, 16);
    const card: MockCard = {
      providerId: `mock_card_${randomUUID()}`,
      status: 'ACTIVE',
      rawStatus: 'ACTIVE',
      maskedPan: `${pan.slice(0, 6)}******${pan.slice(-4)}`,
      brand: pan.startsWith('5') ? 'MASTERCARD' : 'VISA',
      input,
      pan,
    };
    this.cards.set(card.providerId, card);
    this.byIdempotencyKey.set(input.idempotencyKey, card.providerId);
    this.save();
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
    this.save();
    return this.view(card);
  }

  async getSensitiveDetails(id: string): Promise<SensitiveCardDetails> {
    return this.details(this.mustCard(id));
  }

  /** Mock secure iframe backend: one-use, one-minute token → card details. */
  redeemFrameToken(token: string, cardId: string): SensitiveCardDetails | undefined {
    const t = this.frameTokens.get(token);
    this.frameTokens.delete(token);
    for (const [k, v] of this.frameTokens) if (v.expiresAt < Date.now()) this.frameTokens.delete(k);
    if (!t || t.cardId !== cardId || t.expiresAt < Date.now() || !this.cards.has(cardId)) return undefined;
    return this.details(this.mustCard(cardId));
  }

  private details(card: MockCard): SensitiveCardDetails {
    return { pan: card.pan, cvv: '123', expiryMonth: 12, expiryYear: new Date().getFullYear() + 3, nameOnCard: 'MOCK CARDHOLDER' };
  }

  async getRemainingLimits(id: string): Promise<ProviderRemainingLimits> {
    const { controls } = this.mustCard(id).input;
    const spent = this.spent.get(id) ?? 0;
    return {
      currency: controls.currency,
      limits: controls.limits.map((l) => ({ ...l, remaining: l.interval === 'ALL_TIME' ? Math.max(0, l.amount - spent) : l.amount })),
    };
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
    if (body.type === 'card.reissued' || body.type === 'card.activity') {
      const b = body as unknown as { maskedPan?: string };
      return body.type === 'card.reissued'
        ? { kind: 'card.reissued', eventId: body.id, providerCardId: body.providerId, maskedPan: b.maskedPan, raw: body }
        : { kind: 'card.activity', eventId: body.id, providerCardId: body.providerId, type: body.type, raw: body };
    }
    if (body.type === 'card.status') {
      return { kind: 'card.status', eventId: body.id, providerCardId: body.providerId, status: body.status as CardStatus, raw: body };
    }
    return { kind: 'other', eventId: body.id, type: body.type, raw: body };
  }

  // ---- test helpers ----
  recordSpend(providerCardId: string, amount: number): void {
    this.spent.set(providerCardId, (this.spent.get(providerCardId) ?? 0) + amount);
    this.save();
  }

  setCardholderStatus(id: string, status: CardholderStatus): void {
    const ch = this.mustCardholder(id);
    ch.status = status;
    ch.rawStatus = status;
    this.save();
  }

  private load(): void {
    const p = this.opts.persistPath;
    if (!p || !existsSync(p)) return;
    const data = JSON.parse(readFileSync(p, 'utf8')) as {
      cardholders: ProviderCardholder[]; cards: MockCard[]; spent: Array<[string, number]>; events?: TransactionEvent[];
    };
    for (const ch of data.cardholders) this.cardholders.set(ch.providerId, ch);
    for (const c of data.cards) {
      this.cards.set(c.providerId, c);
      this.byIdempotencyKey.set(c.input.idempotencyKey, c.providerId);
    }
    for (const [k, v] of data.spent) this.spent.set(k, v);
    this.transactionEvents.push(...(data.events ?? []));
  }

  /** Persists issuer state (dev only). Also called by DevTools after simulating network events. */
  save(): void {
    const p = this.opts.persistPath;
    if (!p) return;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({
      cardholders: [...this.cardholders.values()], cards: [...this.cards.values()], spent: [...this.spent], events: this.transactionEvents,
    }));
  }

  private view(c: MockCard): ProviderCard {
    return {
      providerId: c.providerId, status: c.status, rawStatus: c.rawStatus, maskedPan: c.maskedPan, brand: c.brand,
      providerCardholderId: c.input.providerCardholderId, controls: c.input.controls, ...(c.input.nickname ? { nickname: c.input.nickname } : {}),
    };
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
