// Composition root: build providers, services and the HTTP server from config.

import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.ts';
import { openDatabase, type Db } from './db/database.ts';
import { buildServer } from './http/server.ts';
import { AirwallexAdapter } from './providers/airwallex/adapter.ts';
import { MockAdapter } from './providers/mock/adapter.ts';
import { ProviderRegistry } from './providers/registry.ts';
import type { CardIssuingProvider } from './providers/types.ts';
import { CardService } from './services/cards.ts';
import { CardholderService } from './services/cardholders.ts';
import { TransactionService } from './services/transactions.ts';
import { UserService } from './services/users.ts';
import { WalletService } from './services/wallet.ts';
import { WebhookService } from './services/webhooks.ts';

export interface Services {
  db: Db;
  providers: ProviderRegistry;
  users: UserService;
  wallet: WalletService;
  cardholders: CardholderService;
  cards: CardService;
  transactions: TransactionService;
  webhooks: WebhookService;
}

export function buildProviders(config: Config): CardIssuingProvider[] {
  const list: CardIssuingProvider[] = [];
  if (config.airwallex) list.push(new AirwallexAdapter(config.airwallex));
  if (config.enableMock) list.push(new MockAdapter());
  // Register new channels here, e.g.: if (config.otherIssuer) list.push(new OtherIssuerAdapter(config.otherIssuer));
  return list;
}

export function buildServices(db: Db, providers: ProviderRegistry, logger?: FastifyBaseLogger): Services {
  const users = new UserService(db);
  const wallet = new WalletService(db);
  const cardholders = new CardholderService(db, providers, users);
  const cards = new CardService(db, providers, cardholders, wallet, { logger });
  const transactions = new TransactionService(db, providers, cards, wallet, { logger });
  const webhooks = new WebhookService(db, providers, cardholders, cards, transactions);
  return { db, providers, users, wallet, cardholders, cards, transactions, webhooks };
}

export function buildApp(config: Config, providers = buildProviders(config)) {
  const db = openDatabase(config.databasePath);
  const registry = new ProviderRegistry(providers, config.defaultProvider);
  let services!: Services;
  const server = buildServer({ apiKey: config.platformApiKey, logger: true, services: (log) => (services = buildServices(db, registry, log)) });
  server.addHook('onClose', async () => db.close());
  return { server, services };
}
