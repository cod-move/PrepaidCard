// The contract every upstream issuing channel must implement.
// Services only ever talk to this interface; adding a channel = adding one adapter + registering it.

import type {
  Address,
  CardControls,
  CardFormFactor,
  CardStatus,
  CardholderStatus,
  CardholderType,
  IdentityDocument,
  PersonName,
  Merchant,
  ProviderName,
  RemainingLimit,
  TransactionEvent,
} from '../domain/types.ts';

export interface CreateCardholderInput {
  type: CardholderType;
  email: string;
  mobileNumber?: string;
  name: PersonName;
  dateOfBirth: string; // YYYY-MM-DD
  address: Address;
  postalAddress?: Address;
  nationality?: string;
  identification?: IdentityDocument;
  /** The end user explicitly consented to screening / identity verification. */
  screeningConsent: boolean;
}

export type UpdateCardholderInput = Partial<Omit<CreateCardholderInput, 'type' | 'email'>>;

export interface ProviderCardholder {
  providerId: string;
  status: CardholderStatus;
  /** Upstream's own status string, kept for debugging. */
  rawStatus: string;
}

export interface CreateCardInput {
  /** Idempotency key. Same key ⇒ upstream must not create a second card. */
  idempotencyKey: string;
  providerCardholderId: string;
  formFactor: CardFormFactor;
  personalized: boolean;
  controls: CardControls;
  nickname?: string;
  /** Free-form references the adapter may forward as upstream metadata. */
  metadata?: Record<string, string>;
  /** Name of the operator creating the card (some upstreams require it). */
  createdBy: string;
  autoCloseDate?: string;
}

export interface UpdateCardInput {
  status?: Extract<CardStatus, 'ACTIVE' | 'INACTIVE' | 'CLOSED'>;
  controls?: CardControls;
  nickname?: string;
}

export interface ProviderCard {
  providerId: string;
  status: CardStatus;
  rawStatus: string;
  maskedPan?: string;
  brand?: string;
}

export interface SensitiveCardDetails {
  pan: string;
  cvv: string;
  expiryMonth: number;
  expiryYear: number;
  nameOnCard?: string;
}

export interface ProviderRemainingLimits {
  currency: string;
  limits: RemainingLimit[];
}

/** Provider-neutral webhook event after parsing. Unknown events are passed through as `other`. */
export type NormalizedEvent =
  | { kind: 'cardholder.status'; eventId: string; providerCardholderId: string; status: CardholderStatus; raw: unknown }
  | { kind: 'card.status'; eventId: string; providerCardId: string; status: CardStatus; raw: unknown }
  | { kind: 'card.transaction_event'; eventId: string; event: TransactionEvent; raw: unknown }
  | { kind: 'other'; eventId: string; type: string; raw: unknown };

export interface WebhookRequest {
  rawBody: string;
  headers: Record<string, string | string[] | undefined>;
}

/** A real-time authorization request from the upstream, normalized. */
export interface AuthorizationRequest {
  /** The id the upstream wants echoed back in the response; also our dedupe key. */
  requestId: string;
  providerCardId: string;
  providerTransactionId?: string;
  lifecycleId?: string;
  /** CLEARING here means a single-message transaction (auth + capture in one). */
  type: 'AUTHORIZATION' | 'CLEARING';
  category?: string;
  /** Amount to authorize in each currency the upstream can bill (minor units). */
  amounts: Array<{ currency: string; amount: number }>;
  transactionAmount: number;
  transactionCurrency: string;
  merchant?: Merchant;
  occurredAt: string;
  raw: unknown;
}

export interface AuthorizationDecision {
  approved: boolean;
  /** Machine-readable code, e.g. approved, insufficient_funds, card_not_active. */
  reason: string;
}

export interface RemoteAuthHandler {
  /** Verifies authenticity (throws WebhookVerificationError) and normalizes the request. */
  parseRequest(req: WebhookRequest): AuthorizationRequest;
  /** HTTP body to send back to the upstream. */
  formatResponse(req: AuthorizationRequest, decision: AuthorizationDecision): unknown;
  /** Body to send when the request cannot be verified or parsed. */
  formatRejection(reason: string): unknown;
}

export interface ListTransactionEventsParams {
  providerCardId: string;
  /** ISO-8601, inclusive. */
  from?: string;
  cursor?: string;
}

export interface CardIssuingProvider {
  readonly name: ProviderName;

  createCardholder(input: CreateCardholderInput): Promise<ProviderCardholder>;
  getCardholder(providerCardholderId: string): Promise<ProviderCardholder>;
  updateCardholder(providerCardholderId: string, input: UpdateCardholderInput): Promise<ProviderCardholder>;

  createCard(input: CreateCardInput): Promise<ProviderCard>;
  getCard(providerCardId: string): Promise<ProviderCard>;
  updateCard(providerCardId: string, input: UpdateCardInput): Promise<ProviderCard>;
  getSensitiveDetails(providerCardId: string): Promise<SensitiveCardDetails>;
  getRemainingLimits(providerCardId: string): Promise<ProviderRemainingLimits>;
  listTransactionEvents(params: ListTransactionEventsParams): Promise<{ items: TransactionEvent[]; nextCursor?: string }>;

  /** Present only when the channel supports real-time authorization (required for WALLET funding). */
  readonly remoteAuth?: RemoteAuthHandler;

  /** Throws WebhookVerificationError when the signature is invalid. */
  parseWebhook(req: WebhookRequest): NormalizedEvent;
}

export class ProviderError extends Error {
  readonly provider: ProviderName;
  readonly httpStatus: number | undefined;
  readonly code: string | undefined;
  /** True when it is safe to retry the same request (network errors, 429, 5xx). */
  readonly retryable: boolean;

  constructor(opts: { provider: ProviderName; message: string; httpStatus?: number; code?: string; retryable: boolean; cause?: unknown }) {
    super(opts.message, { cause: opts.cause });
    this.name = 'ProviderError';
    this.provider = opts.provider;
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.retryable = opts.retryable;
  }
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookVerificationError';
  }
}
