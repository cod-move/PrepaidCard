// Thin HTTP client for the Airwallex API: token caching, version pinning, error mapping.

import { ProviderError } from '../types.ts';

export interface AirwallexClientOptions {
  baseUrl: string;
  /** File Service host (uploads). Default: the API host with api. replaced by files. (api.airwallex.com → files.airwallex.com). */
  filesBaseUrl?: string;
  clientId: string;
  apiKey: string;
  /** Sent as x-api-version so upstream changes never surprise us. */
  apiVersion?: string;
  /** Connected account id, sent as x-on-behalf-of. */
  onBehalfOf?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

type Query = Record<string, string | number | boolean | undefined>;

const PROVIDER = 'airwallex';

/** Response headers that may carry Airwallex's id for a request, most specific first. */
const TRACE_HEADERS = ['x-awx-traceid', 'x-awx-trace-id', 'x-awx-request-id', 'x-request-id', 'request-id', 'x-trace-id', 'x-amzn-trace-id'];

/** Airwallex's id for a failed request, for its support: from a response header, else the error body. */
export function traceIdOf(headers: Headers, body: unknown): string | undefined {
  for (const h of TRACE_HEADERS) {
    const v = headers.get(h);
    if (v) return v.slice(0, 120);
  }
  for (const [k, v] of headers) if (/trace|request-?id/i.test(k) && v) return v.slice(0, 120);
  const b = (body ?? {}) as Record<string, unknown>;
  const v = b.trace_id ?? b.request_id ?? b.traceId;
  return typeof v === 'string' && v ? v.slice(0, 120) : undefined;
}
/** The File Service host for an API host: https://api.sandbox.airwallex.com → https://files.sandbox.airwallex.com. */
export function filesHostOf(baseUrl: string): string {
  const u = new URL(baseUrl);
  if (u.hostname.startsWith('api.')) u.hostname = 'files.' + u.hostname.slice(4);
  return u.origin;
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** Airwallex tokens last 30 minutes; used when expires_at can't be parsed. */
const FALLBACK_TOKEN_TTL_MS = 25 * 60_000;

export class AirwallexClient {
  private readonly opts: Required<Omit<AirwallexClientOptions, 'apiVersion' | 'onBehalfOf'>> &
    Pick<AirwallexClientOptions, 'apiVersion' | 'onBehalfOf'>;

  private token: { value: string; expiresAt: number } | undefined;
  private tokenInFlight: Promise<string> | undefined;

  constructor(options: AirwallexClientOptions) {
    this.opts = {
      timeoutMs: 15_000,
      fetchImpl: globalThis.fetch.bind(globalThis),
      now: Date.now,
      ...options,
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
      filesBaseUrl: (options.filesBaseUrl ?? filesHostOf(options.baseUrl)).replace(/\/+$/, ''),
    };
  }

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>('GET', path, undefined, query);
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, body ?? {});
  }

  /**
   * POST /api/v1/files/upload on the File Service (multipart, field file, at most 20 MB). The returned
   * file_id is what other endpoints take, e.g. a cardholder's identification.document_front_file_id.
   */
  upload(file: { data: Buffer; filename: string; contentType: string }, notes?: string): Promise<{ file_id: string }> {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(file.data)], { type: file.contentType }), file.filename);
    if (notes) form.set('notes', notes.slice(0, 50));
    return this.request('POST', '/api/v1/files/upload', form, undefined, false, this.opts.filesBaseUrl);
  }

  private async request<T>(method: string, path: string, body?: unknown, query?: Query, isRetry = false, base = this.opts.baseUrl): Promise<T> {
    const token = await this.getToken();
    const url = new URL(base + path);
    const form = body instanceof FormData;
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
    if (this.opts.apiVersion) headers['x-api-version'] = this.opts.apiVersion;
    if (this.opts.onBehalfOf) headers['x-on-behalf-of'] = this.opts.onBehalfOf;

    let res: Response;
    try {
      res = await this.opts.fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : form ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (cause) {
      throw new ProviderError({ provider: PROVIDER, message: `Network error calling ${method} ${path}`, retryable: true, cause });
    }

    if (res.status === 401 && !isRetry) {
      // Token revoked/expired early: drop it and retry exactly once.
      this.token = undefined;
      return this.request<T>(method, path, body, query, true, base);
    }

    const text = await res.text();
    const json = text ? safeJson(text) : undefined;

    if (!res.ok) {
      // Validation errors name the offending field in `source` (e.g. individual.address.postcode).
      const err = (json ?? {}) as { code?: string; message?: string; source?: string };
      const detail = err.message ?? err.code ?? (text.slice(0, 200) || res.statusText);
      const traceId = traceIdOf(res.headers, json);
      throw new ProviderError({
        provider: PROVIDER,
        message: `Airwallex ${method} ${path} failed (${res.status}): ${detail}${err.source ? ` [field: ${err.source}]` : ''}${traceId ? ` [trace: ${traceId}]` : ''}`,
        httpStatus: res.status,
        code: err.code,
        traceId,
        retryable: res.status === 429 || res.status >= 500,
      });
    }
    return json as T;
  }

  private async getToken(): Promise<string> {
    const now = this.opts.now();
    if (this.token && this.token.expiresAt - TOKEN_REFRESH_MARGIN_MS > now) return this.token.value;
    // Single-flight: concurrent callers share one login request.
    this.tokenInFlight ??= this.login().finally(() => {
      this.tokenInFlight = undefined;
    });
    return this.tokenInFlight;
  }

  private async login(): Promise<string> {
    let res: Response;
    try {
      res = await this.opts.fetchImpl(`${this.opts.baseUrl}/api/v1/authentication/login`, {
        method: 'POST',
        headers: { 'x-client-id': this.opts.clientId, 'x-api-key': this.opts.apiKey, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (cause) {
      throw new ProviderError({ provider: PROVIDER, message: 'Network error during Airwallex login', retryable: true, cause });
    }
    const text = await res.text();
    const json = safeJson(text) as { token?: string; expires_at?: string; code?: string; message?: string } | undefined;
    if (!res.ok || !json?.token) {
      throw new ProviderError({
        provider: PROVIDER,
        message: `Airwallex login failed (${res.status}): ${json?.message ?? json?.code ?? 'no token returned'}`,
        httpStatus: res.status,
        code: json?.code,
        retryable: res.status === 429 || res.status >= 500,
      });
    }
    const parsed = json.expires_at ? Date.parse(json.expires_at) : NaN;
    const expiresAt = Number.isFinite(parsed) ? parsed : this.opts.now() + FALLBACK_TOKEN_TTL_MS;
    this.token = { value: json.token, expiresAt };
    return json.token;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
