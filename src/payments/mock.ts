// Local-dev gateway: used only when dev tools are on and no real gateway is enabled.
// Orders stay PENDING until the user presses "模拟到账" (POST /app/api/dev/deposits/:id/simulate-paid).

import { WebhookVerificationError } from '../providers/types.ts';
import type { CreatedPayment, CreatePaymentInput, GatewayLimits, GatewayNotification, PaymentGateway } from './types.ts';
import { toMajor } from '../domain/money.ts';
import { PLATFORM_CURRENCIES } from '../services/settings.ts';

export class MockGateway implements PaymentGateway {
  readonly name = 'mock';
  readonly label = '模拟支付（开发）';
  readonly ackBody = 'ok';

  enabled(): boolean {
    return true;
  }

  limits(): GatewayLimits {
    return { currencies: [...PLATFORM_CURRENCIES], minAmount: 100, maxAmount: 100_000_000 };
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    return {
      providerTradeId: `mock_${input.orderId.slice(0, 8)}`,
      payUrl: null,
      payAddress: 'TMockAddressForLocalDevelopmentOnly',
      payAmount: toMajor(input.amount, input.currency).toFixed(2),
      payMethod: 'usdt.trc20',
      expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    };
  }

  async parseNotification(): Promise<GatewayNotification> {
    throw new WebhookVerificationError('The mock gateway has no callbacks');
  }
}
