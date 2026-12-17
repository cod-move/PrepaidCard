import {
  ProviderError,
  type CardDetailsFrame,
  type CardholderPolicy,
  type CardIssuingProvider,
  type CreateCardInput,
  type CreateCardholderInput,
  type IdentityDocumentImage,
  type IssuerRequest,
  type ListTransactionEventsParams,
  type NormalizedEvent,
  type ProviderCard,
  type ProviderCardholder,
  type ProviderRemainingLimits,
  type SensitiveCardDetails,
  type UpdateCardInput,
  type UpdateCardholderInput,
  type WebhookRequest,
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

/** Image types the File Service accepts, with the file extension to name them by. */
const UPLOAD_EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/heic': 'heic' };

export interface AirwallexAdapterOptions extends AirwallexClientOptions {
  /** Channel name (default 'airwallex'); use distinct names to run several Airwallex accounts. */
  name?: string;
  webhookSecret: string;
  /** program.purpose for new cards. COMMERCIAL unless your account is approved for CONSUMER. */
  programPurpose?: AwxProgramPurpose;
  /** Cardholder type for this channel's users (default AUTO: DELEGATE before platform KYC, INDIVIDUAL after). */
  cardholderPolicy?: CardholderPolicy;
  /** shared_secret returned by POST /api/v1/issuing/config/update when remote_auth is initialised. */
  remoteAuthSecret?: string;
  /**
   * How users see full card details. 'iframe' (default): Airwallex-hosted secure iframe, card data never
   * touches this platform, no PCI DSS scope; needs "PAN delegation" enabled by your Airwallex account manager.
   * 'api': GET /cards/{id}/details returns PAN/CVV to this server; only if you are PCI DSS compliant.
   */
  cardDetails?: 'iframe' | 'api';
  /** Host of the secure iframe. */
  pciIframeOrigin?: string;
}

export const AIRWALLEX_PCI_IFRAME_ORIGIN = 'https://airwallex.com';

/** Airwallex iframe langKey values (docs: retrieve-sensitive-card-details/secure-iframes). */
const IFRAME_LANGS = new Set(['en', 'en-US', 'zh', 'zh-Hant', 'fr', 'de', 'es', 'es-419', 'es-MX', 'pt-BR', 'ja', 'ko']);

/** Styling passed in the iframe hash; only Airwallex's allow-listed CSS properties are accepted. */
const IFRAME_RULES = {
  '.details': { fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif', fontSize: '15px', color: '#1f2328' },
  '.details__label': { color: '#6b7280', fontSize: '12px' },
  '.details__value': { fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace', letterSpacing: '0.06em' },
};

const BASE = '/api/v1/issuing';

/** The parts of an Airwallex RFI (docs: api/risk/request_for_information_rfi) we use. */
interface AwxRfiQuestion {
  id: string;
  key?: string;
  title?: { en?: string; zh?: string };
  sources?: Array<{ id?: string; type?: string }>;
  liveness?: { status?: string; url?: string } | null;
  answer?: unknown;
}
interface AwxRfi {
  id: string;
  status: IssuerRequest['status'];
  active_request?: { expires_at?: string; questions?: AwxRfiQuestion[] } | null;
}

function rfiConcerns(r: AwxRfi, cardholderId: string): boolean {
  return (r.active_request?.questions ?? []).some((q) => (q.sources ?? []).some((s) => s.id === cardholderId));
}

function fromRfi(r: AwxRfi): IssuerRequest {
  return {
    id: r.id,
    status: r.status,
    ...(r.active_request?.expires_at ? { expiresAt: r.active_request.expires_at } : {}),
    questions: (r.active_request?.questions ?? []).map((q) => {
      const key = q.key ?? (q.liveness ? 'LIVENESS' : 'OTHER');
      return {
        id: q.id,
        key,
        title: q.title?.zh || q.title?.en || key,
        ...(q.liveness ? { liveness: { status: q.liveness.status ?? 'NOT_STARTED', ...(q.liveness.url ? { url: q.liveness.url } : {}) } } : {}),
        answered: q.answer != null || ['SUBMITTED', 'SUCCEEDED'].includes(q.liveness?.status ?? ''),
      };
    }),
  };
}

export class AirwallexAdapter implements CardIssuingProvider {
  readonly name: string;
  private readonly client: AirwallexClient;
  private readonly webhookSecret: string;
  private readonly programPurpose: AwxProgramPurpose;
  readonly remoteAuth: AirwallexRemoteAuth | undefined;
  /** authorization_controls.allowed_transaction_count = SINGLE */
  readonly supportsSingleUse = true;
  readonly cardholderPolicy: CardholderPolicy;
  readonly createCardDetailsFrame?: (id: string, opts: { lang?: string }) => Promise<CardDetailsFrame>;
  readonly frameOrigins?: readonly string[];
  private readonly cardDetails: 'iframe' | 'api';
  private readonly pciIframeOrigin: string;

  constructor(opts: AirwallexAdapterOptions) {
    this.name = opts.name ?? 'airwallex';
    this.client = new AirwallexClient(opts);
    this.webhookSecret = opts.webhookSecret;
    this.programPurpose = opts.programPurpose ?? 'COMMERCIAL';
    // CONSUMER programs only issue personalized cards ("is_personalized must be true for consumer card"),
    // which need an INDIVIDUAL cardholder: users must pass platform KYC first, whatever was configured.
    this.cardholderPolicy = this.programPurpose === 'CONSUMER' ? 'INDIVIDUAL' : (opts.cardholderPolicy ?? 'AUTO');
    this.cardDetails = opts.cardDetails ?? 'iframe';
    this.pciIframeOrigin = (opts.pciIframeOrigin ?? AIRWALLEX_PCI_IFRAME_ORIGIN).replace(/\/+$/, '');
    if (this.cardDetails === 'iframe') {
      this.createCardDetailsFrame = (id, o) => this.cardDetailsFrame(id, o);
      this.frameOrigins = [new URL(this.pciIframeOrigin).origin];
    }
    this.remoteAuth = opts.remoteAuthSecret ? new AirwallexRemoteAuth({ sharedSecret: opts.remoteAuthSecret, now: opts.now }) : undefined;
  }

  /** GET /issuing/config: authenticates and checks the account has Issuing access. */
  async testConnection(): Promise<void> {
    await this.client.get(`${BASE}/config`);
  }

  /**
   * File Service upload of an ID image, for identification.document_front_file_id / document_back_file_id.
   * Airwallex takes JPG, PNG, BMP, TIFF, HEIC (and PDF) up to 20 MB, not WEBP: a WEBP image is not sent.
   */
  async uploadIdentityDocument(image: IdentityDocumentImage): Promise<string | undefined> {
    const ext = UPLOAD_EXTENSIONS[image.mime];
    if (!ext) return undefined;
    const side = image.side === 'FRONT' ? 'front' : 'back';
    const { file_id: fileId } = await this.client.upload({ data: image.data, filename: `id-${side}.${ext}`, contentType: image.mime }, `ID document ${side}`);
    return fileId;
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
    if (this.cardDetails !== 'api') {
      // Keep the platform out of PCI scope: raw PAN only when explicitly configured.
      throw new ProviderError({ provider: this.name, message: 'Raw card details are disabled (AIRWALLEX_CARD_DETAILS=iframe)', code: 'pan_api_disabled', retryable: false });
    }
    return fromSensitiveDetails(await this.client.get<AwxSensitiveDetails>(`${BASE}/cards/${encodeURIComponent(id)}/details`));
  }

  /** POST /issuing/pantokens/create → one-minute token for https://airwallex.com/issuing/pci/v2/{card_id}/details#{hash}. */
  private async cardDetailsFrame(id: string, opts: { lang?: string }): Promise<CardDetailsFrame> {
    const res = await this.client.post<{ token: string; expires_at?: string }>(`${BASE}/pantokens/create`, { card_id: id });
    if (!res.token) throw new ProviderError({ provider: this.name, message: 'Airwallex returned no PAN token', retryable: true });
    const lang = opts.lang && IFRAME_LANGS.has(opts.lang) ? opts.lang : undefined;
    // Only token, rules and langKey are accepted in the hash; anything else fails with invalid_hash_format.
    const hash = encodeURIComponent(JSON.stringify({ token: res.token, rules: IFRAME_RULES, ...(lang ? { langKey: lang } : {}) }));
    const parsed = res.expires_at ? Date.parse(res.expires_at.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : NaN;
    return {
      url: `${this.pciIframeOrigin}/issuing/pci/v2/${encodeURIComponent(id)}/details#${hash}`,
      messagePrefix: `${id}:details:`,
      expiresAt: new Date(Number.isFinite(parsed) ? parsed : Date.now() + 60_000).toISOString(),
    };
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

  /**
   * GET /api/v1/rfis (types=CARDHOLDER), matched to the cardholder through questions[].sources[]
   * (the list cannot filter by source). Liveness-only RFIs resolve on their own once the check is done.
   */
  async listCardholderRequests(id: string): Promise<IssuerRequest[]> {
    const res = await this.client.get<{ items?: AwxRfi[] }>('/api/v1/rfis', { types: 'CARDHOLDER', statuses: 'ACTION_REQUIRED,ANSWERED', page_size: 100 });
    return (res.items ?? []).filter((r) => rfiConcerns(r, id)).map(fromRfi);
  }

  parseWebhook(req: WebhookRequest): NormalizedEvent {
    verifyAirwallexWebhook(req, this.webhookSecret);
    return normalizeAirwallexEvent(req.rawBody);
  }
}
