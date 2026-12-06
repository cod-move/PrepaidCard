// Provider-neutral domain types. Nothing in here may reference a specific upstream (Airwallex etc.).

export type ProviderName = string;

export const CARDHOLDER_STATUSES = ['INCOMPLETE', 'PENDING', 'READY', 'DISABLED', 'DELETED'] as const;
export type CardholderStatus = (typeof CARDHOLDER_STATUSES)[number];

export const CARD_STATUSES = [
  'CREATING', // local only: row written, upstream call not yet confirmed
  'PENDING',
  'ACTIVE',
  'INACTIVE',
  'BLOCKED',
  'LOST',
  'STOLEN',
  'EXPIRED',
  'CLOSED',
  'FAILED',
  'UNKNOWN',
] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

/** Statuses from which a card can never be used again. */
export const TERMINAL_CARD_STATUSES: ReadonlySet<CardStatus> = new Set(['CLOSED', 'EXPIRED', 'FAILED', 'LOST', 'STOLEN']);

export type CardholderType = 'INDIVIDUAL' | 'DELEGATE';
export type CardFormFactor = 'VIRTUAL' | 'PHYSICAL';
export type LimitInterval = 'PER_TRANSACTION' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'YEARLY' | 'ALL_TIME';

export interface Address {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postcode: string;
  /** ISO 3166-1 alpha-2 */
  country: string;
}

export interface PersonName {
  firstName: string;
  middleName?: string;
  lastName: string;
  title?: string;
}

export interface IdentityDocument {
  type: 'PASSPORT' | 'DRIVERS_LICENSE' | 'ID_CARD';
  number: string;
  country: string;
  expiryDate: string; // YYYY-MM-DD
  state?: string;
  gender?: 'M' | 'F';
  frontFileId?: string;
  backFileId?: string;
}

/**
 * Amounts are integers in the currency's minor unit (e.g. cents) everywhere inside the platform.
 * Adapters convert to whatever the upstream expects.
 */
export interface SpendLimit {
  interval: LimitInterval;
  amount: number;
}

export interface CardControls {
  currency: string;
  limits: SpendLimit[];
  singleUse?: boolean;
  allowedMerchantCategories?: string[];
  allowedMerchantCountries?: string[];
  allowedCurrencies?: string[];
  activeFrom?: string;
  activeTo?: string;
}

/**
 * PREFUNDED: the card's ALL_TIME limit is money reserved from the wallet up front; upstream enforces it.
 * WALLET:    nothing is reserved; every authorization is approved/declined in real time against the
 *            user's wallet balance (requires a provider with remote authorization).
 */
export type FundingMode = 'PREFUNDED' | 'WALLET';

export interface Merchant {
  name?: string;
  categoryCode?: string;
  city?: string;
  country?: string;
}

/** One network message in a card payment's life (auth, incremental auth, reversal, clearing, refund…). */
export interface TransactionEvent {
  providerEventId: string;
  providerCardId: string;
  /** Groups the events of one card payment (auth → clearing / reversal). */
  providerTransactionId: string;
  lifecycleId?: string;
  type: 'AUTHORIZATION' | 'CLEARING' | 'REVERSAL_AUTH' | 'UNKNOWN';
  /** e.g. AUTHORIZATION, INCREMENTAL_AUTHORIZATION, VERIFICATION, REVERSAL, PARTIAL_REVERSAL,
   *  EXPIRED_AUTHORIZATION, CLEARING, PARTIAL_CLEARING, CLEARING_REVERSAL */
  subtype: string;
  result: 'APPROVED' | 'DECLINED';
  /** PURCHASE, MERCHANT_CREDIT, ORIGINAL_CREDIT, DISPUTE_CREDIT, CASH_DISBURSEMENT … */
  category?: string;
  /** Billing amount, minor units, always non-negative. Direction comes from type/subtype/category. */
  amount: number;
  currency: string;
  transactionAmount?: number;
  transactionCurrency?: string;
  merchant?: Merchant;
  failureReason?: string;
  occurredAt: string;
}

export interface RemainingLimit {
  interval: LimitInterval;
  amount: number;
  remaining: number;
}
