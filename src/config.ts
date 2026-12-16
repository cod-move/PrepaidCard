import { z } from 'zod';
import { databaseUrlFromEnv } from './db/database.ts';
import { parseCidrs } from './http/clientIp.ts';

const schema = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('0.0.0.0'),
    PLATFORM_API_KEY: z.string().min(8, 'PLATFORM_API_KEY must be at least 8 characters'),
    // postgres://user:pass@host:5432/db in production. Unset = embedded PostgreSQL (PGlite) under DATA_DIR/pg, for development.
    DATABASE_URL: z.string().optional(),
    // Local state: the embedded database (when DATABASE_URL is unset) and the mock issuer's demo cards.
    DATA_DIR: z.string().default('./data'),
    DEFAULT_PROVIDER: z.string().default('mock'),
    // Web app session cookie: set true behind HTTPS.
    COOKIE_SECURE: z.enum(['true', 'false']).default('false'),
    // Encrypts TOTP secrets at rest. Falls back to a key derived from PLATFORM_API_KEY (set it in production!).
    APP_SECRET: z.string().min(16, 'APP_SECRET must be at least 16 characters').optional(),
    // Base URL used in email links, e.g. https://cards.example.com
    PUBLIC_BASE_URL: z.url().optional(),
    // smtp(s)://user:pass@host:port — unset = emails are only recorded in the outbox (dev).
    SMTP_URL: z.string().optional(),
    MAIL_FROM: z.string().default('VCard <no-reply@localhost>'),
    APP_NAME: z.string().default('VCard'),
    // Extra reverse proxies / CDNs allowed to report the client IP (X-Forwarded-For), e.g. "203.0.113.0/24, 2001:db8::/32".
    // This machine, private networks (Docker, LAN) and Cloudflare are always trusted (Cloudflare unless TRUST_CLOUDFLARE=false).
    TRUSTED_PROXIES: z.string().default(''),
    TRUST_CLOUDFLARE: z.enum(['true', 'false']).default('true'),
    // Demo helpers (test top-up, simulated card payments). Defaults to on only when mock is the default provider.
    ENABLE_DEV_TOOLS: z.enum(['true', 'false']).optional(),
    ENABLE_MOCK_PROVIDER: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),

    AIRWALLEX_BASE_URL: z.url().default('https://api.sandbox.airwallex.com'),
    AIRWALLEX_CLIENT_ID: z.string().optional(),
    AIRWALLEX_API_KEY: z.string().optional(),
    AIRWALLEX_API_VERSION: z.string().optional(),
    AIRWALLEX_ON_BEHALF_OF: z.string().optional(),
    AIRWALLEX_WEBHOOK_SECRET: z.string().optional(),
    // shared_secret from POST /api/v1/issuing/config/update (remote_auth). Enables WALLET cards.
    AIRWALLEX_REMOTE_AUTH_SECRET: z.string().optional(),
    AIRWALLEX_CARD_DETAILS: z.enum(['iframe', 'api']).default('iframe'),
    AIRWALLEX_PCI_IFRAME_ORIGIN: z.url().default('https://airwallex.com'),
    AIRWALLEX_PROGRAM_PURPOSE: z.enum(['COMMERCIAL', 'CONSUMER']).default('COMMERCIAL'),
    // AUTO: DELEGATE before platform KYC, INDIVIDUAL after; DELEGATE / INDIVIDUAL: always that type.
    AIRWALLEX_CARDHOLDER_TYPE: z.enum(['AUTO', 'DELEGATE', 'INDIVIDUAL']).default('AUTO'),
  })
  .transform((env) => ({
    port: env.PORT,
    host: env.HOST,
    platformApiKey: env.PLATFORM_API_KEY,
    databaseUrl: databaseUrlFromEnv({ DATABASE_URL: env.DATABASE_URL, DATA_DIR: env.DATA_DIR }),
    dataDir: env.DATA_DIR,
    defaultProvider: env.DEFAULT_PROVIDER,
    cookieSecure: env.COOKIE_SECURE === 'true',
    appSecret: env.APP_SECRET ?? `derived:${env.PLATFORM_API_KEY}`,
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? `http://localhost:${env.PORT}`).replace(/\/$/, ''),
    smtpUrl: env.SMTP_URL || undefined,
    mailFrom: env.MAIL_FROM,
    appName: env.APP_NAME,
    trustedProxies: parseCidrs(env.TRUSTED_PROXIES),
    trustCloudflare: env.TRUST_CLOUDFLARE === 'true',
    enableDevTools: env.ENABLE_DEV_TOOLS ? env.ENABLE_DEV_TOOLS === 'true' : env.DEFAULT_PROVIDER === 'mock',
    // Mock is on when explicitly enabled or when it's the default provider.
    enableMock: env.ENABLE_MOCK_PROVIDER || env.DEFAULT_PROVIDER === 'mock',
    airwallex:
      env.AIRWALLEX_CLIENT_ID && env.AIRWALLEX_API_KEY
        ? {
            baseUrl: env.AIRWALLEX_BASE_URL,
            clientId: env.AIRWALLEX_CLIENT_ID,
            apiKey: env.AIRWALLEX_API_KEY,
            apiVersion: env.AIRWALLEX_API_VERSION || undefined,
            onBehalfOf: env.AIRWALLEX_ON_BEHALF_OF || undefined,
            webhookSecret: env.AIRWALLEX_WEBHOOK_SECRET ?? '',
            programPurpose: env.AIRWALLEX_PROGRAM_PURPOSE,
            cardholderPolicy: env.AIRWALLEX_CARDHOLDER_TYPE,
            cardDetails: env.AIRWALLEX_CARD_DETAILS,
            pciIframeOrigin: env.AIRWALLEX_PCI_IFRAME_ORIGIN,
            remoteAuthSecret: env.AIRWALLEX_REMOTE_AUTH_SECRET || undefined,
          }
        : undefined,
  }));

export type Config = z.output<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  if (parsed.data.airwallex && !parsed.data.airwallex.webhookSecret) {
    throw new Error('AIRWALLEX_WEBHOOK_SECRET is required when Airwallex is configured');
  }
  return parsed.data;
}
