// Inbound webhook pipeline: verify (adapter) → dedupe/store → dispatch → mark processed.
// A failed dispatch leaves processed_at NULL and surfaces a 5xx so the upstream redelivers.

import { nowIso, type Db } from '../db/database.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { NormalizedEvent, WebhookRequest } from '../providers/types.ts';
import type { CardService } from './cards.ts';
import type { CardholderService } from './cardholders.ts';
import type { TransactionService } from './transactions.ts';

export type WebhookOutcome = 'processed' | 'duplicate' | 'ignored';

export class WebhookService {
  private readonly db: Db;
  private readonly providers: ProviderRegistry;
  private readonly cardholders: CardholderService;
  private readonly cards: CardService;
  private readonly transactions: TransactionService;

  constructor(db: Db, providers: ProviderRegistry, cardholders: CardholderService, cards: CardService, transactions: TransactionService) {
    this.db = db;
    this.providers = providers;
    this.cardholders = cardholders;
    this.cards = cards;
    this.transactions = transactions;
  }

  async handle(providerName: string, req: WebhookRequest): Promise<WebhookOutcome> {
    const provider = this.providers.get(providerName);
    const event = provider.parseWebhook(req); // throws WebhookVerificationError on bad signature

    const existing = this.db
      .prepare('SELECT processed_at FROM webhook_events WHERE provider = ? AND event_id = ?')
      .get(provider.name, event.eventId) as { processed_at: string | null } | undefined;
    if (existing?.processed_at) return 'duplicate';
    if (!existing) {
      this.db
        .prepare('INSERT INTO webhook_events (provider, event_id, type, payload, received_at) VALUES (?, ?, ?, ?, ?)')
        .run(provider.name, event.eventId, eventType(event), req.rawBody, nowIso());
    }

    let outcome: WebhookOutcome;
    try {
      outcome = await this.dispatch(provider.name, event);
    } catch (err) {
      this.db
        .prepare('UPDATE webhook_events SET last_error = ? WHERE provider = ? AND event_id = ?')
        .run(String(err instanceof Error ? err.message : err).slice(0, 1000), provider.name, event.eventId);
      throw err;
    }
    this.db
      .prepare('UPDATE webhook_events SET processed_at = ?, last_error = NULL WHERE provider = ? AND event_id = ?')
      .run(nowIso(), provider.name, event.eventId);
    return outcome;
  }

  private async dispatch(provider: string, event: NormalizedEvent): Promise<WebhookOutcome> {
    switch (event.kind) {
      case 'cardholder.status':
        return this.cardholders.applyStatus(provider, event.providerCardholderId, event.status) ? 'processed' : 'ignored';
      case 'card.status':
        return (await this.cards.applyProviderStatus(provider, event.providerCardId, event.status)) ? 'processed' : 'ignored';
      case 'card.transaction_event':
        return this.transactions.applyEvent(provider, event.event).applied ? 'processed' : 'ignored';
      case 'other':
        return 'ignored';
    }
    return 'ignored';
  }
}

function eventType(e: NormalizedEvent): string {
  return e.kind === 'other' ? e.type : e.kind;
}
