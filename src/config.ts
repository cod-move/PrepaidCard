import { z } from 'zod';

const schema = z
  .object({
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('0.0.0.0'),
    PLATFORM_API_KEY: z.string().min(8, 'PLATFORM_API_KEY must be at least 8 characters'),
    DATABASE_PATH: z.string().default('./data/app.db'),
    DEFAULT_PROVIDER: z.string().default('mock'),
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
    AIRWALLEX_PROGRAM_PURPOSE: z.enum(['COMMERCIAL', 'CONSUMER']).default('COMMERCIAL'),
  })
  .transform((env) => ({
    port: env.PORT,
    host: env.HOST,
    platformApiKey: env.PLATFORM_API_KEY,
    databasePath: env.DATABASE_PATH,
    defaultProvider: env.DEFAULT_PROVIDER,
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
