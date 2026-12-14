// BEpusdt (https://github.com/v03413/bepusdt) — self-hosted USDT/USDC collection, Epusdt-compatible API.
//
//   POST {baseUrl}/api/v1/order/create-transaction   JSON body, signed
//   → { status_code: 200, message, data: { trade_id, order_id, amount, actual_amount, token, expiration_time, payment_url } }
//   POST {notify_url}  JSON { trade_id, order_id, amount(number), actual_amount(string), token, block_transaction_id, signature, status }
//        status 1 = waiting, 2 = paid, 3 = expired. Any HTTP 200 acknowledges; we answer "ok".
//
// Signature (utils.EpusdtSign in BEpusdt): drop `signature`, drop null/"" values (0 is kept), sort keys
// by byte order, join "k=v" with "&", append the API token, md5, lowercase hex. Values are formatted
// like Go's %v on a JSON-decoded value, which for numbers matches JS String(n) (shortest round-trip form).

import { createHash, timingSafeEqual } from 'node:crypto';
import { currencyExponent, toMajor } from '../domain/money.ts';
import { WebhookVerificationError } from '../providers/types.ts';
import { BEPUSDT_FIATS, type BepusdtSettings } from '../services/settings.ts';
import {
  PaymentGatewayError,
  type CreatedPayment,
  type CreatePaymentInput,
  type GatewayLimits,
  type GatewayNotification,
  type NotifiedOrder,
  type PaymentGateway,
} from './types.ts';

export function bepusdtSign(params: Record<string, unknown>, token: string): string {
  const keys = Object.keys(params)
    .filter((k) => k !== 'signature' && params[k] !== null && params[k] !== undefined && params[k] !== '')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const base = keys.map((k) => `${k}=${String(params[k])}`).join('&');
  return createHash('md5').update(base + token).digest('hex');
}

export interface BepusdtConfig extends BepusdtSettings {
  /** Decrypted API token. */
  apiToken: string | undefined;
}

type Fetch = typeof fetch;

export class BepusdtGateway implements PaymentGateway {
  readonly name = 'bepusdt';
  readonly label = 'USDT 充值（BEpusdt）';
  readonly ackBody = 'ok';
  private readonly config: () => BepusdtConfig;
  private readonly fetchImpl: Fetch;

  constructor(config: () => BepusdtConfig, fetchImpl: Fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  enabled(): boolean {
    const c = this.config();
    return c.enabled && Boolean(c.baseUrl) && Boolean(c.apiToken);
  }

  limits(): GatewayLimits {
    const c = this.config();
    // Every fiat BEpusdt can price; the platform's currency settings pick which ones users see.
    return { currencies: [...BEPUSDT_FIATS], minAmount: c.minAmount, maxAmount: c.maxAmount };
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    const c = this.config();
    if (!this.enabled()) throw new PaymentGatewayError('BEpusdt 未配置或未启用');
    const body: Record<string, unknown> = {
      order_id: input.orderId,
      amount: toMajor(input.amount, input.currency),
      fiat: input.currency,
      trade_type: c.tradeType,
      notify_url: input.notifyUrl,
      redirect_url: input.redirectUrl,
      name: input.description,
      timeout: c.timeout,
      ...(c.rate ? { rate: c.rate } : {}),
    };
    body.signature = bepusdtSign(body, c.apiToken!);

    let res: Response;
    try {
      res = await this.fetchImpl(`${c.baseUrl.replace(/\/+$/, '')}/api/v1/order/create-transaction`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new PaymentGatewayError(`无法连接支付网关：${err instanceof Error ? err.message : String(err)}`, true);
    }
    const text = await res.text();
    let json: { status_code?: number; message?: string; data?: Record<string, unknown> };
    try {
      json = JSON.parse(text);
    } catch {
      throw new PaymentGatewayError(`支付网关返回异常（HTTP ${res.status}）`, res.status >= 500);
    }
    if (json.status_code !== 200 || !json.data) {
      throw new PaymentGatewayError(`支付网关拒绝下单：${json.message ?? `HTTP ${res.status}`}`, res.status >= 500);
    }
    const d = json.data;
    if (String(d.order_id ?? '') !== input.orderId || !d.trade_id) throw new PaymentGatewayError('支付网关返回的订单号不匹配');
    return {
      providerTradeId: String(d.trade_id),
      payUrl: typeof d.payment_url === 'string' && /^https?:\/\//.test(d.payment_url) ? d.payment_url : null,
      payAddress: d.token ? String(d.token) : null,
      payAmount: d.actual_amount !== undefined ? String(d.actual_amount) : null,
      payMethod: typeof d.trade_type === 'string' ? d.trade_type : c.tradeType,
      expiresAt: expiry(d.expiration_time, c.timeout),
    };
  }

  async parseNotification(rawBody: string, orderOf: (orderId: string) => Promise<NotifiedOrder | undefined>): Promise<GatewayNotification> {
    const c = this.config();
    if (!c.apiToken) throw new WebhookVerificationError('BEpusdt token not configured');
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new WebhookVerificationError('Invalid JSON');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new WebhookVerificationError('Invalid body');
    const given = Buffer.from(String(body.signature ?? ''));
    const expected = Buffer.from(bepusdtSign(body, c.apiToken));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new WebhookVerificationError('Invalid BEpusdt signature');

    const orderId = String(body.order_id ?? '');
    const status = Number(body.status);
    const cur = (await orderOf(orderId))?.currency;
    const paid = typeof body.amount === 'number' || typeof body.amount === 'string' ? Number(body.amount) : NaN;
    return {
      orderId,
      providerTradeId: String(body.trade_id ?? ''),
      status: status === 2 ? 'PAID' : status === 3 ? 'EXPIRED' : 'PENDING',
      amount: cur && Number.isFinite(paid) ? Math.round(paid * 10 ** currencyExponent(cur)) : null,
      payAmount: body.actual_amount !== undefined ? String(body.actual_amount) : null,
      txId: body.block_transaction_id ? String(body.block_transaction_id) : null,
    };
  }
}

/** expiration_time is a unix timestamp in seconds in Epusdt; tolerate a relative value too. */
function expiry(v: unknown, timeout: number): string {
  const n = Number(v);
  if (Number.isFinite(n) && n > 1_000_000_000) return new Date(n * 1000).toISOString();
  if (Number.isFinite(n) && n > 0) return new Date(Date.now() + n * 1000).toISOString();
  return new Date(Date.now() + timeout * 1000).toISOString();
}
