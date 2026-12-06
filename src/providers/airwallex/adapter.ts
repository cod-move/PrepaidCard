import type {
  CardIssuingProvider,
  CreateCardInput,
  CreateCardholderInput,
  ListTransactionEventsParams,
  NormalizedEvent,
  ProviderCard,
  ProviderCardholder,
  ProviderRemainingLimits,
  SensitiveCardDetails,
  UpdateCardInput,
  UpdateCardholderInput,
  WebhookRequest,
} from '../types.ts';
import type { TransactionEvent } from '../../domain/types.ts';
import { AirwallexRemoteAuth } from './remoteAuth.ts';
import { AirwallexClient, type AirwallexClientOptions } from './client.ts';
import {
  fromCard,
  fromCardholder,
  fromRemainingLimits,
  fromSensitiveDetails,
  fromTransactionEvent,
  toCreateCardBody,
  toCreateCardholderBody,
  toUpdateCardBody,
  toUpdateCardholderBody,
  type AwxCard,
  type AwxCardholder,
  type AwxCardTransactionEvent,
  type AwxProgramPurpose,
  type AwxRemainingLimits,
  type AwxSensitiveDetails,
} from './mapper.ts';
import { normalizeAirwallexEvent, verifyAirwallexWebhook } from './webhook.ts';

export interface AirwallexAdapterOptions extends AirwallexClientOptions {
  webhookSecret: string;
  /** program.purpose for new cards. COMMERCIAL unless your account is approved for CONSUMER. */
  programPurpose?: AwxProgramPurpose;
  /** shared_secret returned by POST /api/v1/issuing/config/update when remote_auth is initialised. */
  remoteAuthSecret?: string;
}

const BASE = '/api/v1/issuing';

export class AirwallexAdapter implements CardIssuingProvider {
  readonly name = 'airwallex';
  private readonly client: AirwallexClient;
  private readonly webhookSecret: string;
  private readonly programPurpose: AwxProgramPurpose;
  readonly remoteAuth: AirwallexRemoteAuth | undefined;

  constructor(opts: AirwallexAdapterOptions) {
    this.client = new AirwallexClient(opts);
    this.webhookSecret = opts.webhookSecret;
    this.programPurpose = opts.programPurpose ?? 'COMMERCIAL';
    this.remoteAuth = opts.remoteAuthSecret ? new AirwallexRemoteAuth({ sharedSecret: opts.remoteAuthSecret, now: opts.now }) : undefined;
  }

  async createCardholder(input: CreateCardholderInput): Promise<ProviderCardholder> {
    return fromCardholder(await this.client.post<AwxCardholder>(`${BASE}/cardholders/create`, toCreateCardholderBody(input)));
  }

  async getCardholder(id: string): Promise<ProviderCardholder> {
    return fromCardholder(await this.client.get<AwxCardholder>(`${BASE}/cardholders/${encodeURIComponent(id)}`));
  }

  async updateCardholder(id: string, input: UpdateCardholderInput): Promise<ProviderCardholder> {
    return fromCardholder(
      await this.client.post<AwxCardholder>(`${BASE}/cardholders/${encodeURIComponent(id)}/update`, toUpdateCardholderBody(input)),
    );
  }

  async createCard(input: CreateCardInput): Promise<ProviderCard> {
    return fromCard(await this.client.post<AwxCard>(`${BASE}/cards/create`, toCreateCardBody(input, this.programPurpose)));
  }

  async getCard(id: string): Promise<ProviderCard> {
    return fromCard(await this.client.get<AwxCard>(`${BASE}/cards/${encodeURIComponent(id)}`));
  }

  async updateCard(id: string, input: UpdateCardInput): Promise<ProviderCard> {
    return fromCard(await this.client.post<AwxCard>(`${BASE}/cards/${encodeURIComponent(id)}/update`, toUpdateCardBody(input)));
  }

  async getSensitiveDetails(id: string): Promise<SensitiveCardDetails> {
    return fromSensitiveDetails(await this.client.get<AwxSensitiveDetails>(`${BASE}/cards/${encodeURIComponent(id)}/details`));
  }

  async getRemainingLimits(id: string): Promise<ProviderRemainingLimits> {
    return fromRemainingLimits(await this.client.get<AwxRemainingLimits>(`${BASE}/cards/${encodeURIComponent(id)}/limits`));
  }

  async listTransactionEvents(params: ListTransactionEventsParams): Promise<{ items: TransactionEvent[]; nextCursor?: string }> {
    const res = await this.client.get<{ items?: AwxCardTransactionEvent[]; page_after?: string | null }>(`${BASE}/card_transaction_events`, {
      card_id: params.providerCardId,
      from_created_at: params.from,
      page: params.cursor,
      page_size: 100,
    });
    const items = (res.items ?? []).map(fromTransactionEvent);
    return { items, nextCursor: items.length && res.page_after ? res.page_after : undefined };
  }

  parseWebhook(req: WebhookRequest): NormalizedEvent {
    verifyAirwallexWebhook(req, this.webhookSecret);
    return normalizeAirwallexEvent(req.rawBody);
  }
}
