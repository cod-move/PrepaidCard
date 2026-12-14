// EPay (易支付, the common "彩虹易支付" protocol, MD5 signing) — Alipay / WeChat Pay etc. collected in CNY.
//
//   submit mode:  redirect the payer to GET {baseUrl}/submit.php?pid&type&out_trade_no&notify_url&return_url&name&money&sign&sign_type
//   mapi mode:    POST {baseUrl}/mapi.php (form) + clientip, device
//                 → { code: 1, msg, trade_no, payurl? | qrcode? | urlscheme? }
//   notify:       GET (some sites POST a form) {notify_url}?pid&trade_no&out_trade_no&type&name&money&trade_status&sign&sign_type
//                 trade_status TRADE_SUCCESS = paid. Answer the plain text "success", or the site keeps retrying.
//   return:       the payer's browser comes back to return_url with the same signed parameters.
//
// Signature: drop sign, sign_type and empty values, sort keys by ASCII, join "k=v" with "&" (values not
// URL-encoded), append the merchant key directly (no "&key="), md5, lowercase hex.
//
// EPay only knows CNY. A wallet currency is topped up through it at the admin-set rate (CNY per unit);
// the CNY amount is fixed on the order and the callback must match it exactly.

import { createHash, timingSafeEqual } from 'node:crypto';
import { toMajor } from '../domain/money.ts';
import { WebhookVerificationError } from '../providers/types.ts';
import type { EpaySettings, EpayType } from '../services/settings.ts';
import {
  PaymentGatewayError,
  type CreatedPayment,
  type CreatePaymentInput,
  type GatewayLimits,
  type GatewayNotification,
  type NotifiedOrder,
  type PaymentGateway,
} from './types.ts';

export const EPAY_TYPE_LABELS: Record<EpayType, string> = {
  alipay: '支付宝',
  wxpay: '微信支付',
  qqpay: 'QQ 钱包',
  bank: '云闪付',
  jdpay: '京东支付',
  paypal: 'PayPal',
};

export function epaySign(params: Record<string, string | undefined>, key: string): string {
  const base = Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== undefined && params[k] !== '')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return createHash('md5').update(base + key, 'utf8').digest('hex');
}

/** Wallet amount (minor units) → CNY string with 2 decimals at `rate` CNY per unit. */
export function toCny(amount: number, currency: string, rate: string): string {
  const fen = Math.round(toMajor(amount, currency) * Number(rate) * 100);
  return (Math.max(fen, 1) / 100).toFixed(2);
}

export interface EpayConfig extends EpaySettings {
  /** Decrypted merchant key. */
  merchantKey: string | undefined;
}

type Fetch = typeof fetch;

export class EpayGateway implements PaymentGateway {
  readonly name = 'epay';
  readonly label = '易支付';
  readonly ackBody = 'success';
  private readonly config: () => EpayConfig;
  private readonly fetchImpl: Fetch;

  constructor(config: () => EpayConfig, fetchImpl: Fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  enabled(): boolean {
    const c = this.config();
    return c.enabled && Boolean(c.baseUrl) && Boolean(c.pid) && Boolean(c.merchantKey) && this.limits().currencies.length > 0;
  }

  limits(): GatewayLimits {
    const c = this.config();
    const currencies = Object.entries(c.rates).filter(([, r]) => r && Number(r) > 0).map(([cur]) => cur);
    return { currencies, minAmount: c.minAmount, maxAmount: c.maxAmount };
  }

  methods(): Array<{ id: string; label: string }> {
    return this.config().types.map((t) => ({ id: t, label: EPAY_TYPE_LABELS[t] }));
  }

  payCurrency(): { currency: string; rates: Record<string, string> } {
    return { currency: 'CNY', rates: Object.fromEntries(Object.entries(this.config().rates).filter(([, r]) => r && Number(r) > 0)) };
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    const c = this.config();
    if (!this.enabled()) throw new PaymentGatewayError('易支付未配置或未启用');
    const type = (input.method ?? c.types[0]) as EpayType;
    if (!c.types.includes(type)) throw new PaymentGatewayError('不支持的支付方式');
    const rate = c.rates[input.currency as keyof EpaySettings['rates']];
    if (!rate || !(Number(rate) > 0)) throw new PaymentGatewayError(`易支付不支持 ${input.currency}`);
    const money = toCny(input.amount, input.currency, rate);
    const base = c.baseUrl.replace(/\/+$/, '');
    const expiresAt = new Date(Date.now() + c.timeoutMinutes * 60_000).toISOString();
    const params: Record<string, string> = {
      pid: c.pid,
      type,
      out_trade_no: input.orderId,
      notify_url: input.notifyUrl,
      return_url: input.redirectUrl,
      name: input.description.slice(0, 120),
      money,
    };
    const common = { payAmount: money, payMethod: `epay.${type}`, expiresAt };

    if (c.mode === 'submit') {
      const signed = { ...params, sign: epaySign(params, c.merchantKey!), sign_type: 'MD5' };
      return { providerTradeId: '', payUrl: `${base}/submit.php?${new URLSearchParams(signed)}`, payAddress: null, ...common };
    }

    const body: Record<string, string> = { ...params, clientip: input.clientIp ?? '127.0.0.1', device: input.device ?? 'pc' };
    const signed = { ...body, sign: epaySign(body, c.merchantKey!), sign_type: 'MD5' };
    let res: Response;
    try {
      res = await this.fetchImpl(`${base}/mapi.php`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(signed).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new PaymentGatewayError(`无法连接易支付：${err instanceof Error ? err.message : String(err)}`, true);
    }
    const text = await res.text();
    let json: { code?: number | string; msg?: string; trade_no?: string; payurl?: string; qrcode?: string; urlscheme?: string };
    try {
      json = JSON.parse(text.replace(/^﻿/, ''));
    } catch {
      throw new PaymentGatewayError(`易支付返回异常（HTTP ${res.status}）`, res.status >= 500);
    }
    if (Number(json.code) !== 1) throw new PaymentGatewayError(`易支付拒绝下单：${json.msg ?? `HTTP ${res.status}`}`, res.status >= 500);
    const link = [json.payurl, json.urlscheme].find((u) => typeof u === 'string' && /^(https?|alipays?|weixin):\/\//i.test(u)) ?? null;
    const qr = typeof json.qrcode === 'string' && json.qrcode ? json.qrcode : null;
    if (!link && !qr) throw new PaymentGatewayError('易支付没有返回支付链接');
    // A QR code's content goes in payAddress: the order page renders it as a QR to scan.
    return { providerTradeId: String(json.trade_no ?? ''), payUrl: link, payAddress: qr, ...common };
  }

  async parseNotification(rawBody: string, orderOf: (orderId: string) => Promise<NotifiedOrder | undefined>): Promise<GatewayNotification> {
    const c = this.config();
    if (!c.merchantKey) throw new WebhookVerificationError('EPay key not configured');
    const p = Object.fromEntries(new URLSearchParams(rawBody.replace(/^\?/, ''))) as Record<string, string | undefined>;
    const given = Buffer.from(String(p.sign ?? '').toLowerCase());
    const expected = Buffer.from(epaySign(p, c.merchantKey));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new WebhookVerificationError('Invalid EPay signature');
    if (p.pid !== c.pid) throw new WebhookVerificationError('EPay pid does not match');

    const orderId = String(p.out_trade_no ?? '');
    const order = await orderOf(orderId);
    // The CNY amount was fixed on the order: anything else is a mismatch (reported as -1 so it is never credited).
    const sameMoney = order?.payAmount != null && p.money !== undefined && Math.round(Number(p.money) * 100) === Math.round(Number(order.payAmount) * 100);
    return {
      orderId,
      providerTradeId: String(p.trade_no ?? ''),
      status: p.trade_status === 'TRADE_SUCCESS' ? 'PAID' : 'PENDING',
      amount: order ? (sameMoney ? order.amount : -1) : null,
      payAmount: p.money ?? null,
      txId: p.api_trade_no || p.trade_no || null,
    };
  }
}
