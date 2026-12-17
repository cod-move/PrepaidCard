// Composition root: build providers, services and the HTTP server from config.

import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.ts';
import { openDatabase, type Db } from './db/database.ts';
import { buildServer } from './http/server.ts';
import { trustedProxies } from './http/clientIp.ts';
import { AirwallexAdapter } from './providers/airwallex/adapter.ts';
import { MockAdapter } from './providers/mock/adapter.ts';
import { ProviderRegistry } from './providers/registry.ts';
import type { CardIssuingProvider } from './providers/types.ts';
import { RateLimiter } from './security/rateLimit.ts';
import { SecretBox } from './security/secretBox.ts';
import { BepusdtGateway } from './payments/bepusdt.ts';
import { EpayGateway } from './payments/epay.ts';
import { MockGateway } from './payments/mock.ts';
import type { PaymentGateway } from './payments/types.ts';
import { AdminService } from './services/admin.ts';
import { DepositService } from './services/deposits.ts';
import { SettingsService } from './services/settings.ts';
import { AuthService } from './services/auth.ts';
import { BrandingService } from './services/branding.ts';
import { FeeService } from './services/fees.ts';
import { Mailer } from './services/mailer.ts';
import { TokenService } from './services/tokens.ts';
import { CardService } from './services/cards.ts';
import { CouponService } from './services/coupons.ts';
import { ReferralService } from './services/referrals.ts';
import { DevToolsService } from './services/devtools.ts';
import { CardholderService } from './services/cardholders.ts';
import { KycService } from './services/kyc.ts';
import { ChannelService } from './services/channels.ts';
import { TransactionService } from './services/transactions.ts';
import { UserService } from './services/users.ts';
import { WalletService } from './services/wallet.ts';
import { WebhookService } from './services/webhooks.ts';

export interface Services {
  db: Db;
  providers: ProviderRegistry;
  users: UserService;
  auth: AuthService;
  devtools: DevToolsService;
  wallet: WalletService;
  cardholders: CardholderService;
  kyc: KycService;
  channels: ChannelService;
  cards: CardService;
  transactions: TransactionService;
  webhooks: WebhookService;
  fees: FeeService;
  mailer: Mailer;
  admin: AdminService;
  settings: SettingsService;
  deposits: DepositService;
  coupons: CouponService;
  referrals: ReferralService;
  branding: BrandingService;
}

export interface ServiceOptions {
  appSecret: string;
  publicBaseUrl: string;
  smtpUrl?: string;
  mailFrom: string;
  appName: string;
  /** Dev tools also enable the mock payment gateway (when no real gateway is on). */
  enableDevTools?: boolean;
  /** Where mock channels created in the admin console keep their state; undefined = memory. */
  dataDir?: string;
}

const DEFAULT_SERVICE_OPTIONS: ServiceOptions = {
  appSecret: 'dev-only-secret-change-me',
  publicBaseUrl: 'http://localhost:3000',
  mailFrom: 'VCard <no-reply@localhost>',
  appName: 'VCard',
};

export function buildProviders(config: Config): CardIssuingProvider[] {
  const list: CardIssuingProvider[] = [];
  if (config.airwallex) list.push(new AirwallexAdapter(config.airwallex));
  if (config.enableMock) {
    // Keep the mock issuer's state in the data folder so local demo cards survive restarts.
    const persistPath = join(config.dataDir, 'mock-issuer.json');
    list.push(new MockAdapter({ persistPath, secureFrame: config.enableDevTools }));
  }
  // Register new channels here, e.g.: if (config.otherIssuer) list.push(new OtherIssuerAdapter(config.otherIssuer));
  return list;
}

export async function buildServices(db: Db, providers: ProviderRegistry, logger?: FastifyBaseLogger, options: Partial<ServiceOptions> = {}): Promise<Services> {
  const o = { ...DEFAULT_SERVICE_OPTIONS, ...options };
  const box = new SecretBox(o.appSecret);
  const settings = new SettingsService(db, box);
  await settings.init();
  const channels = new ChannelService(db, box, providers, settings, { devTools: o.enableDevTools, dataDir: o.dataDir, publicBaseUrl: o.publicBaseUrl });
  await channels.init();
  const branding = new BrandingService(settings, o.appName);
  const appName = () => branding.name();
  const fees = new FeeService(db);
  const users = new UserService(db);
  const wallet = new WalletService(db, fees);
  const kyc = new KycService(db, box);
  const cardholders = new CardholderService(db, providers, users, (userId) => kyc.approvedIdentity(userId), (userId) => kyc.approvedDocumentImages(userId));
  const coupons = new CouponService(db);
  // Registers itself on the wallet: every fee a referred user pays credits their referrer's commission.
  const referrals = new ReferralService(db, wallet);
  const cards = new CardService(db, providers, cardholders, wallet, {
    logger,
    fees,
    coupons,
    referrals,
    maxCards: async (userId, kind) => {
      const u = await users.get(userId);
      const c = settings.get('cards');
      return kind === 'singleUse' ? (u.maxSingleUseCards ?? c.defaultMaxSingleUseCards) : (u.maxCards ?? c.defaultMaxCards);
    },
    defaultAmountRanges: () => {
      const c = settings.get('cards');
      return { regular: c.regular, singleUse: c.singleUse };
    },
  });
  const transactions = new TransactionService(db, providers, cards, wallet, { logger, fees });
  const webhooks = new WebhookService(db, providers, cardholders, cards, transactions);
  const mailer = new Mailer(db, { smtpUrl: o.smtpUrl, from: o.mailFrom, logger, settings, senderName: appName });
  const auth = new AuthService({
    db, users, tokens: new TokenService(db), mailer, box, limiter: new RateLimiter(),
    publicBaseUrl: o.publicBaseUrl, appName, devOutbox: o.enableDevTools,
  });
  const devtools = new DevToolsService(providers, cards, transactions, wallet);
  const admin = new AdminService(db, wallet);
  const gateways: PaymentGateway[] = [
    new BepusdtGateway(() => ({ ...settings.get('bepusdt'), apiToken: settings.secret('bepusdt', 'token') })),
    new EpayGateway(() => ({ ...settings.get('epay'), merchantKey: settings.secret('epay', 'key') })),
    // Register more gateways here; users choose between the enabled ones.
    ...(o.enableDevTools ? [new MockGateway()] : []),
  ];
  // Top-up currencies: the platform setting; before it was first saved, the ones picked in the BEpusdt settings.
  const depositCurrencies = () =>
    !settings.updatedAt('currencies') && settings.updatedAt('bepusdt') ? settings.get('bepusdt').currencies : settings.get('currencies').deposit;
  const deposits = new DepositService(db, wallet, { gateways, fees, currencies: depositCurrencies, publicBaseUrl: o.publicBaseUrl, appName, logger });
  return { db, providers, users, auth, devtools, wallet, cardholders, kyc, channels, cards, transactions, webhooks, fees, mailer, admin, settings, deposits, coupons, referrals, branding };
}

export async function buildApp(config: Config, providers = buildProviders(config)) {
  const db = await openDatabase(config.databaseUrl);
  const registry = new ProviderRegistry(providers, config.defaultProvider);
  let services!: Services;
  const server = await buildServer({
    apiKey: config.platformApiKey,
    trustProxy: trustedProxies({ extra: config.trustedProxies, cloudflare: config.trustCloudflare }),
    logger: true,
    webApp: { cookieSecure: config.cookieSecure, devTools: config.enableDevTools },
    services: async (log) => (services = await buildServices(db, registry, log, { ...config, dataDir: config.dataDir })),
  });
  server.addHook('onClose', async () => db.close());
  return { server, services };
}
