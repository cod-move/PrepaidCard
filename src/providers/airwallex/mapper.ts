// Translation between platform domain objects and Airwallex wire format.
// Field names follow https://www.airwallex.com/docs/api/issuing/cardholders and /issuing/cards.

import { toMajor, toMinor } from '../../domain/money.ts';
import { upstreamState } from '../../domain/regions.ts';
import {
  CARD_STATUSES,
  CARDHOLDER_STATUSES,
  type Address,
  type CardControls,
  type CardStatus,
  type CardholderStatus,
  type IdentityDocument,
  type LimitInterval,
  type PersonName,
  type TransactionEvent,
} from '../../domain/types.ts';
import type {
  CreateCardInput,
  CreateCardholderInput,
  ProviderCard,
  ProviderCardholder,
  ProviderRemainingLimits,
  SensitiveCardDetails,
  UpdateCardInput,
  UpdateCardholderInput,
} from '../types.ts';

// ---------- wire types (only the fields we use) ----------

export interface AwxAddress {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postcode: string;
  country: string;
}

export interface AwxCardholder {
  cardholder_id: string;
  status: string;
  type?: string;
  email?: string;
}

export interface AwxCard {
  card_id: string;
  card_status: string;
  card_number?: string;
  brand?: string;
  cardholder_id?: string;
  nick_name?: string;
  authorization_controls?: {
    allowed_transaction_count?: string;
    transaction_limits?: { currency?: string; limits?: Array<{ interval: LimitInterval; amount: number }> };
    allowed_merchant_categories?: string[];
    allowed_merchant_countries?: string[];
    allowed_currencies?: string[];
    active_from?: string;
    active_to?: string;
  };
}

export interface AwxSensitiveDetails {
  card_number: string;
  cvv: string;
  expiry_month: number;
  expiry_year: number;
  name_on_card?: string;
}

export interface AwxRemainingLimits {
  currency: string;
  limits: Array<{ amount: number; interval: LimitInterval; remaining: number }>;
}

export type AwxProgramPurpose = 'COMMERCIAL' | 'CONSUMER';

// ---------- status mapping ----------

const cardholderStatuses = new Set<string>(CARDHOLDER_STATUSES);
const cardStatuses = new Set<string>(CARD_STATUSES);

export function mapCardholderStatus(raw: string): CardholderStatus {
  // Unknown upstream status is treated as PENDING: never let an unknown state look "READY".
  return cardholderStatuses.has(raw) ? (raw as CardholderStatus) : 'PENDING';
}

export function mapCardStatus(raw: string): CardStatus {
  return raw !== 'CREATING' && cardStatuses.has(raw) ? (raw as CardStatus) : 'UNKNOWN';
}

// ---------- requests ----------

function address(a: Address): AwxAddress {
  // Airwallex wants a subdivision code (CA, NSW…); names are mapped, countries without states send none.
  return { line1: a.line1, line2: a.line2, city: a.city, state: upstreamState(a.country, a.state), postcode: a.postcode, country: a.country };
}

function name(n: PersonName) {
  return { first_name: n.firstName, middle_name: n.middleName, last_name: n.lastName, title: n.title };
}

function identification(d: IdentityDocument) {
  return {
    type: d.type,
    number: d.number,
    country: d.country,
    expiry_date: d.expiryDate,
    state: d.state,
    gender: d.gender,
    document_front_file_id: d.frontFileId,
    document_back_file_id: d.backFileId,
  };
}

export function toCreateCardholderBody(input: CreateCardholderInput) {
  // DELEGATE cardholders (non-personalized cards only) take just email + optional mobile (used for 3DS);
  // the individual block is for INDIVIDUAL cardholders. See /docs/issuing/get-started/create-cardholders.
  if (input.type === 'DELEGATE') {
    return { type: input.type, email: input.email, mobile_number: input.mobileNumber };
  }
  return {
    type: input.type,
    email: input.email,
    mobile_number: input.mobileNumber,
    postal_address: input.postalAddress ? address(input.postalAddress) : undefined,
    individual: {
      name: name(input.name),
      date_of_birth: input.dateOfBirth,
      address: address(input.address),
      nationality: input.nationality,
      express_consent_obtained: input.screeningConsent ? 'yes' : 'no',
      identification: input.identification ? identification(input.identification) : undefined,
    },
  };
}

/**
 * Airwallex requires composite objects (e.g. `name`) to be sent whole, and per the schema may still
 * require the core individual fields on update — callers should pass complete objects.
 */
export function toUpdateCardholderBody(input: UpdateCardholderInput) {
  const individual: Record<string, unknown> = {};
  if (input.name) individual.name = name(input.name);
  if (input.dateOfBirth) individual.date_of_birth = input.dateOfBirth;
  if (input.address) individual.address = address(input.address);
  if (input.nationality) individual.nationality = input.nationality;
  if (input.identification) individual.identification = identification(input.identification);
  if (input.screeningConsent !== undefined) individual.express_consent_obtained = input.screeningConsent ? 'yes' : 'no';
  return {
    // DELEGATE → INDIVIDUAL upgrade: send type with the complete individual block; Airwallex keeps the
    // cardholder DELEGATE until the identity check passes (docs: create-cardholders, "upgrade").
    type: input.type,
    mobile_number: input.mobileNumber,
    postal_address: input.postalAddress ? address(input.postalAddress) : undefined,
    individual: Object.keys(individual).length ? individual : undefined,
  };
}

export function toAuthorizationControls(c: CardControls) {
  return {
    allowed_transaction_count: c.singleUse ? 'SINGLE' : 'MULTIPLE',
    transaction_limits: {
      currency: c.currency,
      limits: c.limits.map((l) => ({ interval: l.interval, amount: toMajor(l.amount, c.currency) })),
    },
    allowed_merchant_categories: c.allowedMerchantCategories,
    allowed_merchant_countries: c.allowedMerchantCountries,
    allowed_currencies: c.allowedCurrencies,
    active_from: c.activeFrom,
    active_to: c.activeTo,
  };
}

export function toCreateCardBody(input: CreateCardInput, programPurpose: AwxProgramPurpose) {
  return {
    request_id: input.idempotencyKey,
    cardholder_id: input.providerCardholderId,
    created_by: input.createdBy,
    form_factor: input.formFactor,
    is_personalized: input.personalized,
    program: input.bin ? { purpose: programPurpose, bin: input.bin } : { purpose: programPurpose },
    authorization_controls: toAuthorizationControls(input.controls),
    nick_name: input.nickname,
    metadata: input.metadata ? sanitizeMetadata(input.metadata) : undefined,
    auto_close_date: input.autoCloseDate,
  };
}

export function toUpdateCardBody(input: UpdateCardInput) {
  return {
    card_status: input.status,
    authorization_controls: input.controls ? toAuthorizationControls(input.controls) : undefined,
    nick_name: input.nickname,
  };
}

/** Airwallex: at most 20 keys, key ≤ 20 chars, value ≤ 150 chars. */
export function sanitizeMetadata(md: Record<string, string>): Record<string, string> {
  const entries = Object.entries(md);
  if (entries.length > 20) throw new RangeError('Airwallex metadata supports at most 20 keys');
  for (const [k, v] of entries) {
    if (k.length > 20) throw new RangeError(`Airwallex metadata key too long: ${k}`);
    if (v.length > 150) throw new RangeError(`Airwallex metadata value too long for key: ${k}`);
  }
  return md;
}

// ---------- responses ----------

export function fromCardholder(c: AwxCardholder): ProviderCardholder {
  const type = c.type === 'INDIVIDUAL' || c.type === 'DELEGATE' ? c.type : undefined;
  return { providerId: c.cardholder_id, status: mapCardholderStatus(c.status), rawStatus: c.status, ...(type ? { type } : {}) };
}

export function fromCard(c: AwxCard): ProviderCard {
  const controls = fromAuthorizationControls(c.authorization_controls);
  return {
    providerId: c.card_id, status: mapCardStatus(c.card_status), rawStatus: c.card_status, maskedPan: c.card_number, brand: c.brand,
    ...(c.cardholder_id ? { providerCardholderId: c.cardholder_id } : {}),
    ...(controls ? { controls } : {}),
    ...(c.nick_name ? { nickname: c.nick_name } : {}),
  };
}

/** authorization_controls → CardControls (amounts to minor units); undefined without a limits currency. */
export function fromAuthorizationControls(a: AwxCard['authorization_controls']): CardControls | undefined {
  const currency = a?.transaction_limits?.currency;
  if (!a || !currency) return undefined;
  return {
    currency,
    limits: (a.transaction_limits?.limits ?? []).map((l) => ({ interval: l.interval, amount: toMinor(l.amount, currency) })),
    ...(a.allowed_transaction_count === 'SINGLE' ? { singleUse: true } : {}),
    ...(a.allowed_merchant_categories?.length ? { allowedMerchantCategories: a.allowed_merchant_categories } : {}),
    ...(a.allowed_merchant_countries?.length ? { allowedMerchantCountries: a.allowed_merchant_countries } : {}),
    ...(a.allowed_currencies?.length ? { allowedCurrencies: a.allowed_currencies } : {}),
    ...(a.active_from ? { activeFrom: a.active_from } : {}),
    ...(a.active_to ? { activeTo: a.active_to } : {}),
  };
}

export function fromSensitiveDetails(d: AwxSensitiveDetails): SensitiveCardDetails {
  return { pan: d.card_number, cvv: d.cvv, expiryMonth: Number(d.expiry_month), expiryYear: Number(d.expiry_year), nameOnCard: d.name_on_card };
}

/** /api/v1/issuing/card_transaction_events object (three-level transaction model). */
export interface AwxCardTransactionEvent {
  id: string;
  type?: string;
  subtype?: string;
  process_result?: string;
  failure_reason?: string;
  card_id: string;
  card_transaction_id: string;
  lifecycle_id?: string;
  billing_amount: number;
  billing_currency: string;
  transaction_amount?: number;
  transaction_currency?: string;
  transaction_category?: string;
  transacted_at?: string;
  created_at?: string;
  merchant?: { name?: string; category_code?: string; city?: string; country?: string };
}

const EVENT_TYPES = new Set(['AUTHORIZATION', 'CLEARING', 'REVERSAL_AUTH']);

export function fromTransactionEvent(e: AwxCardTransactionEvent): TransactionEvent {
  const currency = e.billing_currency.toUpperCase();
  const txCurrency = e.transaction_currency?.toUpperCase();
  return {
    providerEventId: e.id,
    providerCardId: e.card_id,
    providerTransactionId: e.card_transaction_id,
    lifecycleId: e.lifecycle_id,
    type: e.type && EVENT_TYPES.has(e.type) ? (e.type as TransactionEvent['type']) : 'UNKNOWN',
    subtype: e.subtype ?? e.type ?? 'UNKNOWN',
    result: e.process_result === 'DECLINED' ? 'DECLINED' : 'APPROVED',
    category: e.transaction_category,
    // Sign convention is undocumented: direction is derived from type/subtype/category instead.
    amount: toMinor(Math.abs(e.billing_amount), currency),
    currency,
    transactionAmount: e.transaction_amount !== undefined && txCurrency ? toMinor(Math.abs(e.transaction_amount), txCurrency) : undefined,
    transactionCurrency: txCurrency,
    merchant: e.merchant
      ? { name: e.merchant.name?.trim(), categoryCode: e.merchant.category_code, city: e.merchant.city?.trim(), country: e.merchant.country }
      : undefined,
    failureReason: e.failure_reason,
    occurredAt: e.transacted_at ?? e.created_at ?? new Date().toISOString(),
  };
}

export function fromRemainingLimits(r: AwxRemainingLimits): ProviderRemainingLimits {
  return {
    currency: r.currency,
    limits: (r.limits ?? []).map((l) => ({
      interval: l.interval,
      amount: toMinor(l.amount, r.currency),
      remaining: toMinor(l.remaining, r.currency),
    })),
  };
}
