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

/** Identity data for a real-name (INDIVIDUAL) cardholder. */
export interface CardholderIdentity {
  name: PersonName;
  dateOfBirth: string; // YYYY-MM-DD
  address: Address;
  postalAddress?: Address;
  nationality?: string;
  identification?: IdentityDocument;
  /** The end user explicitly consented to screening / identity verification. */
  screeningConsent: boolean;
}

/**
 * Which cardholder a channel creates for its users:
 *   AUTO: DELEGATE until the user passes platform KYC, INDIVIDUAL after (DELEGATEs are upgraded);
 *   DELEGATE: always DELEGATE (non-personalized cards), identities are never sent to this channel;
 *   INDIVIDUAL: always INDIVIDUAL, so users must pass platform KYC before their first card here.
 */
export type CardholderPolicy = 'AUTO' | 'DELEGATE' | 'INDIVIDUAL';
export const CARDHOLDER_POLICIES = ['AUTO', 'DELEGATE', 'INDIVIDUAL'] as const;

/**
 * DELEGATE: non-personalized cards only, just an email (+ mobile for 3DS); no KYC.
 * INDIVIDUAL: real-name cardholder, identity required; cards may be personalized.
 */
export type CreateCardholderInput =
  | { type: 'DELEGATE'; email: string; mobileNumber?: string }
  | ({ type: 'INDIVIDUAL'; email: string; mobileNumber?: string } & CardholderIdentity);

/** Partial identity update; with type INDIVIDUAL (and complete identity) it upgrades a DELEGATE cardholder. */
export type UpdateCardholderInput = Partial<CardholderIdentity> & { mobileNumber?: string; type?: 'INDIVIDUAL' };

export interface ProviderCardholder {
  providerId: string;
  status: CardholderStatus;
  /** Upstream's current type, when it reports one (a DELEGATE stays DELEGATE until an upgrade is approved). */
  type?: CardholderType;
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
  /** Issue on a specific BIN (card product). Upstream account must be enabled for BIN selection. */
  bin?: string;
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
  /** On reads (getCard), for adopting a card opened at the issuer directly: its cardholder, controls, nickname. */
  providerCardholderId?: string;
  controls?: CardControls;
  nickname?: string;
}

export interface SensitiveCardDetails {
  pan: string;
  cvv: string;
  expiryMonth: number;
  expiryYear: number;
  nameOnCard?: string;
}

/**
 * A short-lived upstream-hosted page that shows PAN/expiry/CVV inside an iframe, so card data never
 * reaches the platform (no PCI scope). The page reports to its parent via postMessage with
 * `type` = `${messagePrefix}mounted|loading|loaded|error|resize`.
 */
export interface CardDetailsFrame {
  /** iframe src. Carries a one-minute token in its fragment: load it at once, never log it. */
  url: string;
  messagePrefix: string;
  expiresAt: string;
}

/** What the client gets when the user asks to see full card details. */
export type CardDetailsDisplay =
  | ({ mode: 'iframe' } & CardDetailsFrame)
  | ({ mode: 'direct' } & SensitiveCardDetails);

export interface ProviderRemainingLimits {
  currency: string;
  limits: RemainingLimit[];
}

/** Provider-neutral webhook event after parsing. Unknown events are passed through as `other`. */
export type NormalizedEvent =
  | { kind: 'cardholder.status'; eventId: string; providerCardholderId: string; status: CardholderStatus; type?: CardholderType; raw: unknown }
  | { kind: 'card.status'; eventId: string; providerCardId: string; status: CardStatus; raw: unknown }
  | { kind: 'card.transaction_event'; eventId: string; event: TransactionEvent; raw: unknown }
  /** Card renewed upstream: same card id, new expiry/CVV (and maybe number). */
  | { kind: 'card.reissued'; eventId: string; providerCardId: string; maskedPan?: string; raw: unknown }
  /** Something changed in a card's transactions but the payload is not a transaction event: pull them (idempotent). */
  | { kind: 'card.activity'; eventId: string; providerCardId: string; type: string; raw: unknown }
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

/** An ID document image from the platform's KYC, for issuers that take the images with the identity. */
export interface IdentityDocumentImage {
  side: 'FRONT' | 'BACK';
  mime: string;
  data: Buffer;
}

export interface CardIssuingProvider {
  readonly name: ProviderName;

  createCardholder(input: CreateCardholderInput): Promise<ProviderCardholder>;
  getCardholder(providerCardholderId: string): Promise<ProviderCardholder>;
  updateCardholder(providerCardholderId: string, input: UpdateCardholderInput): Promise<ProviderCardholder>;
  /**
   * Uploads an ID document image and returns the upstream file id to send as identification.frontFileId /
   * backFileId (undefined: the issuer does not take this format). Absent: the issuer takes no images.
   */
  uploadIdentityDocument?(image: IdentityDocumentImage): Promise<string | undefined>;

  createCard(input: CreateCardInput): Promise<ProviderCard>;
  getCard(providerCardId: string): Promise<ProviderCard>;
  updateCard(providerCardId: string, input: UpdateCardInput): Promise<ProviderCard>;
  /** Raw PAN/CVV. Only used when the channel has no hosted display (puts the platform in PCI scope). */
  getSensitiveDetails(providerCardId: string): Promise<SensitiveCardDetails>;
  /**
   * Upstream-hosted secure display. When present, the platform uses it instead of getSensitiveDetails.
   * `lang` is a BCP-47-ish hint such as zh or en.
   */
  createCardDetailsFrame?(providerCardId: string, opts: { lang?: string }): Promise<CardDetailsFrame>;
  /** Origins the web app must allow in CSP frame-src for createCardDetailsFrame. */
  readonly frameOrigins?: readonly string[];
  getRemainingLimits(providerCardId: string): Promise<ProviderRemainingLimits>;
  listTransactionEvents(params: ListTransactionEventsParams): Promise<{ items: TransactionEvent[]; nextCursor?: string }>;

  /** Present only when the channel supports real-time authorization (required for WALLET funding). */
  readonly remoteAuth?: RemoteAuthHandler;
  /** Upstream can issue single-use cards (one successful transaction, then unusable). */
  readonly supportsSingleUse?: boolean;
  /** Cardholder type this channel creates (default AUTO). */
  readonly cardholderPolicy?: CardholderPolicy;

  /** Throws WebhookVerificationError when the signature is invalid. */
  parseWebhook(req: WebhookRequest): NormalizedEvent;

  /** Cheap authenticated call used by the admin console's "test connection". Throws on failure. */
  testConnection?(): Promise<void>;

  /**
   * Open requests for information the issuer raised about a cardholder (e.g. Airwallex RFI: liveness
   * check, ID copy, proof of address), newest first. Absent when the channel has no such concept.
   */
  listCardholderRequests?(providerCardholderId: string): Promise<IssuerRequest[]>;
}

/** An issuer's request for more information about a cardholder. */
export interface IssuerRequest {
  id: string;
  /** ACTION_REQUIRED: waiting for the cardholder; ANSWERED: under the issuer's review. */
  status: 'ACTION_REQUIRED' | 'ANSWERED' | 'CLOSED';
  expiresAt?: string;
  questions: Array<{
    id: string;
    /** e.g. LIVENESS, ID_COPY, PROOF_OF_ADDRESS. */
    key: string;
    title: string;
    /** Liveness check the cardholder completes on a phone with a camera. */
    liveness?: { status: string; url?: string };
    answered: boolean;
  }>;
}

export class ProviderError extends Error {
  readonly provider: ProviderName;
  readonly httpStatus: number | undefined;
  readonly code: string | undefined;
  /** True when it is safe to retry the same request (network errors, 429, 5xx). */
  readonly retryable: boolean;
  /** Upstream's id for the failed request (quote it to the issuer's support). */
  readonly traceId: string | undefined;

  constructor(opts: { provider: ProviderName; message: string; httpStatus?: number; code?: string; retryable: boolean; traceId?: string; cause?: unknown }) {
    super(opts.message, { cause: opts.cause });
    this.name = 'ProviderError';
    this.provider = opts.provider;
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.retryable = opts.retryable;
    this.traceId = opts.traceId;
  }
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookVerificationError';
  }
}
