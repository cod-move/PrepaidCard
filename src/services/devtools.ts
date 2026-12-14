// Local demo helpers. Only wired up when ENABLE_DEV_TOOLS is on, and only act on mock-provider cards.
// They drive the same code paths as production: TransactionService.authorize + applyEvent.

import { randomUUID } from 'node:crypto';
import { AppError, notFound } from '../errors.ts';
import { MockAdapter } from '../providers/mock/adapter.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { AuthorizationDecision, AuthorizationRequest } from '../providers/types.ts';
import type { TransactionEvent } from '../domain/types.ts';
import type { CardService } from './cards.ts';
import type { CardTransaction, TransactionService } from './transactions.ts';
import type { DepositResult, WalletService } from './wallet.ts';

export interface SimulateRequest {
  amount: number;
  merchantName: string;
  mcc: string;
  merchantCountry?: string;
  /** Merchant's currency; differs from the card currency ⇒ FX fee applies. */
  merchantCurrency?: string;
  /** clear = auth + clearing, pending = auth only, reverse = auth + reversal, refund = merchant credit */
  outcome: 'clear' | 'pending' | 'reverse' | 'refund';
}

export class DevToolsService {
  private readonly providers: ProviderRegistry;
  private readonly cards: CardService;
  private readonly transactions: TransactionService;
  private readonly wallet: WalletService;

  constructor(providers: ProviderRegistry, cards: CardService, transactions: TransactionService, wallet: WalletService) {
    this.providers = providers;
    this.cards = cards;
    this.transactions = transactions;
    this.wallet = wallet;
  }

  deposit(userId: string, currency: string, amount: number): Promise<DepositResult> {
    return this.wallet.deposit(userId, currency, amount, `dev-deposit-${randomUUID()}`);
  }

  async simulate(userId: string, cardId: string, s: SimulateRequest): Promise<{ decision: AuthorizationDecision; transaction?: CardTransaction }> {
    const card = await this.cards.get(cardId);
    if (card.userId !== userId) throw notFound('Card');
    const provider = this.providers.get(card.provider);
    if (!(provider instanceof MockAdapter) || !card.providerCardId) {
      throw new AppError(400, 'dev_tools_mock_only', '模拟交易仅支持本地 mock 渠道的卡');
    }
    const pcid = card.providerCardId;
    const txId = `sim-tx-${randomUUID()}`;
    const merchant = { name: s.merchantName, categoryCode: s.mcc, country: s.merchantCountry ?? 'US' };
    const mcur = (s.merchantCurrency ?? card.currency).toUpperCase();
    const ev = (subtype: string, type: TransactionEvent['type'], extra: Partial<TransactionEvent> = {}): TransactionEvent => ({
      providerEventId: `sim-evt-${randomUUID()}`, providerCardId: pcid, providerTransactionId: txId, type, subtype,
      result: 'APPROVED', category: 'PURCHASE', amount: s.amount, currency: card.currency,
      transactionAmount: s.amount, transactionCurrency: mcur, merchant, occurredAt: new Date().toISOString(), ...extra,
    });
    const apply = async (e: TransactionEvent) => {
      provider.transactionEvents.push(e);
      provider.save();
      return (await this.transactions.applyEvent(provider.name, e)).transaction;
    };

    if (s.outcome === 'refund') {
      const tx = await apply(ev('CLEARING', 'CLEARING', { category: 'MERCHANT_CREDIT' }));
      if (card.fundingMode === 'PREFUNDED') provider.recordSpend(pcid, -s.amount);
      return { decision: { approved: true, reason: 'refund' }, transaction: tx };
    }

    // Upstream-side checks the mock issuer would enforce before asking us (PREFUNDED cards rely on them).
    if (card.fundingMode === 'PREFUNDED') {
      const allTime = (await provider.getRemainingLimits(pcid)).limits.find((l) => l.interval === 'ALL_TIME');
      if (allTime && s.amount > allTime.remaining) return { decision: { approved: false, reason: 'card_limit_exceeded' } };
    }

    const requestId = `sim-evt-${randomUUID()}`;
    const req: AuthorizationRequest = {
      requestId, providerCardId: pcid, providerTransactionId: txId, type: 'AUTHORIZATION', category: 'PURCHASE',
      amounts: [{ currency: card.currency, amount: s.amount }], transactionAmount: s.amount, transactionCurrency: mcur,
      merchant, occurredAt: new Date().toISOString(), raw: { simulated: true },
    };
    const decision = await this.transactions.authorize(provider.name, req);
    if (!decision.approved) {
      await apply(ev('AUTHORIZATION', 'AUTHORIZATION', { providerEventId: requestId, result: 'DECLINED', failureReason: decision.reason }));
      return { decision, transaction: await this.findTx(cardId, txId) };
    }

    let tx = await apply(ev('AUTHORIZATION', 'AUTHORIZATION', { providerEventId: requestId }));
    if (s.outcome === 'clear') {
      tx = await apply(ev('CLEARING', 'CLEARING'));
      if (card.fundingMode === 'PREFUNDED') provider.recordSpend(pcid, s.amount);
    } else if (s.outcome === 'reverse') {
      tx = await apply(ev('REVERSAL', 'REVERSAL_AUTH'));
    }
    return { decision, transaction: tx };
  }

  private async findTx(cardId: string, providerTxId: string): Promise<CardTransaction | undefined> {
    return (await this.transactions.listByCard(cardId, 50)).find((t) => t.providerTransactionId === providerTxId);
  }
}
