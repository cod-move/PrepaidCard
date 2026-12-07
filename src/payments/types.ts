// Payment gateway port: how users fund their wallet. Same idea as the card-issuing adapters:
// the platform talks to this interface; BEpusdt is the first implementation, more can be added
// (register them in buildGateways in app.ts).

export interface GatewayLimits {
  /** Wallet currencies this gateway can collect. */
  currencies: string[];
  /** Per-order limits in minor units. */
  minAmount: number;
  maxAmount: number;
}

export interface CreatePaymentInput {
  /** Our deposit order id (sent to the gateway as its merchant order number). */
  orderId: string;
  currency: string;
  /** Minor units. */
  amount: number;
  /** Where the gateway POSTs status changes. */
  notifyUrl: string;
  /** Where the hosted checkout sends the user afterwards. */
  redirectUrl: string;
  description: string;
}

export interface CreatedPayment {
  providerTradeId: string;
  /** Hosted checkout page, if the gateway has one. */
  payUrl: string | null;
  /** Address to pay to (crypto gateways). */
  payAddress: string | null;
  /** Amount the payer must send, in `payMethod` units, exactly as quoted. */
  payAmount: string | null;
  /** e.g. usdt.trc20 */
  payMethod: string | null;
  expiresAt: string | null;
}

export type GatewayPaymentStatus = 'PENDING' | 'PAID' | 'EXPIRED';

export interface GatewayNotification {
  orderId: string;
  providerTradeId: string;
  status: GatewayPaymentStatus;
  /** The fiat amount the gateway says was paid, minor units of the order currency (for cross-checking). */
  amount: number | null;
  payAmount: string | null;
  txId: string | null;
}

export interface PaymentGateway {
  readonly name: string;
  /** Human label for the UI. */
  readonly label: string;
  /** Configured and switched on. */
  enabled(): boolean;
  limits(): GatewayLimits;
  createPayment(input: CreatePaymentInput): Promise<CreatedPayment>;
  /**
   * Verifies authenticity (throws WebhookVerificationError) and normalizes a callback.
   * `currencyOf` resolves the order currency so the gateway can convert the paid amount to minor units.
   */
  parseNotification(rawBody: string, currencyOf: (orderId: string) => string | undefined): GatewayNotification;
  /** Body to answer a successfully handled callback with. */
  readonly ackBody: string;
}

export class PaymentGatewayError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'PaymentGatewayError';
    this.retryable = retryable;
  }
}
