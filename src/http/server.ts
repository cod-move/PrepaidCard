import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { Services } from '../app.ts';
import { AppError } from '../errors.ts';
import { ProviderError, WebhookVerificationError } from '../providers/types.ts';
import { registerApiRoutes, registerRemoteAuthRoutes, registerWebhookRoutes } from './routes.ts';

export interface ServerOptions {
  apiKey: string;
  logger: boolean;
  /** Services are built after Fastify so they can share its logger. */
  services: (log: FastifyBaseLogger) => Services;
}

export function buildServer(opts: ServerOptions): FastifyInstance {
  const app = Fastify({
    logger: opts.logger
      ? { redact: { paths: ['req.headers["x-api-key"]', 'req.headers.authorization', 'req.headers["x-signature"]'], censor: '[redacted]' } }
      : false,
    bodyLimit: 256 * 1024,
  });
  const services = opts.services(app.log);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: 'validation_error', message: 'Invalid request', issues: err.issues } });
    }
    if (err instanceof AppError) return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    if (err instanceof WebhookVerificationError) return reply.status(401).send({ error: { code: 'invalid_signature', message: err.message } });
    if (err instanceof ProviderError) {
      req.log.warn({ err }, 'upstream error');
      return reply
        .status(err.retryable ? 503 : 502)
        .send({ error: { code: err.retryable ? 'upstream_unavailable' : 'upstream_error', message: err.message, upstreamCode: err.code } });
    }
    if (err instanceof RangeError) return reply.status(400).send({ error: { code: 'invalid_argument', message: err.message } });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: { code: 'bad_request', message: (err as Error).message } });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal_error', message: 'Internal server error' } });
  });

  app.get('/health', async () => ({ ok: true, providers: services.providers.names() }));

  app.register(async (api) => {
    const expected = Buffer.from(opts.apiKey);
    api.addHook('onRequest', async (req, reply) => {
      const given = Buffer.from(String(req.headers['x-api-key'] ?? ''));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return reply.status(401).send({ error: { code: 'unauthorized', message: 'Missing or invalid x-api-key' } });
      }
    });
    registerApiRoutes(api, services);
  }, { prefix: '/v1' });

  // Keep the raw body on upstream-facing routes: signatures are computed over the exact bytes received.
  const rawBody = (scope: FastifyInstance) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  };
  app.register(async (hooks) => {
    rawBody(hooks);
    registerWebhookRoutes(hooks, services);
  }, { prefix: '/webhooks' });
  app.register(async (ra) => {
    rawBody(ra);
    registerRemoteAuthRoutes(ra, services);
  }, { prefix: '/remote-auth' });

  return app;
}
