import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { Services } from '../app.ts';
import { AppError } from '../errors.ts';
import { MockAdapter } from '../providers/mock/adapter.ts';
import { ProviderError, WebhookVerificationError } from '../providers/types.ts';
import { registerAdminRoutes } from './adminRoutes.ts';
import { registerAppRoutes, type WebAppOptions } from './appRoutes.ts';
import { registerVersionedAssets } from './assets.ts';
import { trustedProxies } from './clientIp.ts';
import { parseLang, translateMessage, withLang } from '../i18n/index.ts';
import { registerApiRoutes, registerRemoteAuthRoutes, registerWebhookRoutes } from './routes.ts';

const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url));

/** frameSources: hosts of issuers' secure card-details iframes (e.g. https://airwallex.com). */
function securityHeaders(frameSources: readonly string[], frameAncestors = "'none'"): Record<string, string> {
  const frame = frameSources.length ? `frame-src ${[...new Set(frameSources)].join(' ')}; ` : '';
  return {
    'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; ${frame}frame-ancestors ${frameAncestors}; base-uri 'none'; form-action 'self'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': frameAncestors === "'self'" ? 'SAMEORIGIN' : 'DENY',
  };
}

export interface ServerOptions {
  apiKey: string;
  logger: boolean;
  /** End-user web app. Omit to serve only the platform API. */
  webApp?: WebAppOptions;
  /** Which peers may report the client's address in X-Forwarded-For. Default: this machine, private networks, Cloudflare. */
  trustProxy?: (addr: string) => boolean;
  /** Services are built after Fastify so they can share its logger. */
  services: (log: FastifyBaseLogger) => Services | Promise<Services>;
}

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger
      ? {
          redact: {
            paths: ['req.headers["x-api-key"]', 'req.headers.authorization', 'req.headers["x-signature"]', 'req.headers.cookie', 'res.headers["set-cookie"]'],
            censor: '[redacted]',
          },
        }
      : false,
    bodyLimit: 256 * 1024,
    // req.ip = the real client behind Nginx / Docker / Cloudflare (see clientIp.ts).
    trustProxy: opts.trustProxy ?? trustedProxies(),
  });
  const services = await opts.services(app.log);

  // The request's language (Accept-Language; the user app sends the chosen one) for emails and messages.
  app.addHook('onRequest', (req, _reply, done) => withLang(parseLang(req.headers['accept-language']), done));

  app.setErrorHandler((err, req, reply) => {
    const t = (message: string) => translateMessage(message, parseLang(req.headers['accept-language']));
    if (err instanceof ZodError) {
      const first = err.issues[0];
      const message = first ? `${first.path.join('.') || 'request'}: ${t(first.message)}` : 'Invalid request';
      return reply.status(400).send({ error: { code: 'validation_error', message, issues: err.issues } });
    }
    if (err instanceof AppError) return reply.status(err.status).send({ error: { code: err.code, message: t(err.message) } });
    if (err instanceof WebhookVerificationError) return reply.status(401).send({ error: { code: 'invalid_signature', message: err.message } });
    if (err instanceof ProviderError) {
      req.log.warn({ err, provider: err.provider, upstreamStatus: err.httpStatus, upstreamCode: err.code, upstreamTraceId: err.traceId }, 'upstream error');
      return reply
        // Not 502: proxies such as Cloudflare replace an origin 502/504 with their own error page.
        .status(err.retryable ? 503 : 424)
        .send({ error: { code: err.retryable ? 'upstream_unavailable' : 'upstream_error', message: err.message, upstreamStatus: err.httpStatus ?? null, upstreamCode: err.code ?? null, upstreamTraceId: err.traceId ?? null } });
    }
    if (err instanceof RangeError) return reply.status(400).send({ error: { code: 'invalid_argument', message: err.message } });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: { code: 'bad_request', message: t((err as Error).message) } });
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
  // Payment gateway callbacks (BEpusdt: JSON POST; EPay: GET query or form POST). Authenticated by
  // the gateway's signature, not a session.
  app.register(async (pay) => {
    rawBody(pay);
    const query = (url: string) => (url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
    pay.post('/:gateway/notify', async (req, reply) => {
      const { gateway } = req.params as { gateway: string };
      const ack = await services.deposits.handleNotification(gateway, String(req.body ?? ''));
      return reply.type('text/plain; charset=utf-8').send(ack);
    });
    pay.get('/:gateway/notify', async (req, reply) => {
      const { gateway } = req.params as { gateway: string };
      const ack = await services.deposits.handleNotification(gateway, query(req.url));
      return reply.type('text/plain; charset=utf-8').send(ack);
    });
    // The payer's browser back from the gateway's cashier: apply signed results, then show the order.
    pay.get('/:gateway/return/:id', async (req, reply) => {
      const { gateway, id } = req.params as { gateway: string; id: string };
      return reply.redirect(await services.deposits.handleReturn(gateway, id, query(req.url)), 302);
    });
  }, { prefix: '/payments' });

  if (opts.webApp) {
    const web = opts.webApp;
    // Channels can be added at runtime, so the iframe allow-list is recomputed when it changes.
    let cached: { key: string; headers: Record<string, string> } | undefined;
    const headersNow = () => {
      const frameSources = services.providers.all().flatMap((p) => p.frameOrigins ?? []);
      const key = frameSources.join(' ');
      if (cached?.key !== key) cached = { key, headers: securityHeaders(frameSources) };
      return cached.headers;
    };
    // The mock secure-iframe page must be frameable by our own app (dev only).
    const mockFrameHeaders = securityHeaders([], "'self'");
    app.addHook('onRequest', async (req, reply) => {
      if (!web.devTools && req.url.startsWith('/dev/')) return reply.status(404).send({ error: { code: 'not_found', message: 'Not found' } });
    });
    app.addHook('onSend', async (req, reply, payload) => {
      const h = req.url.startsWith('/dev/mock-pci') ? mockFrameHeaders : headersNow();
      for (const [k, v] of Object.entries(h)) if (!reply.hasHeader(k)) reply.header(k, v);
      // Unversioned static files: revalidate every time (versioned ones and APIs set their own).
      if (!reply.hasHeader('cache-control')) reply.header('Cache-Control', 'no-cache');
      return payload;
    });
    if (web.devTools) {
      // Backend of the mock issuer's "secure iframe": token-authenticated like the real thing, no session.
      app.post('/dev/mock-pci/details', async (req, reply) => {
        const { token, card } = (req.body ?? {}) as { token?: unknown; card?: unknown };
        const mock = services.providers.all().find((p): p is MockAdapter => p instanceof MockAdapter);
        const details = mock && typeof token === 'string' && typeof card === 'string' ? mock.redeemFrameToken(token, card) : undefined;
        reply.header('Cache-Control', 'no-store');
        if (!details) return reply.status(401).send({ error: { code: 'cannot_retrieve_details', message: 'Token invalid or expired' } });
        return details;
      });
    }
    app.register(async (scope) => registerAppRoutes(scope, services, web), { prefix: '/app/api' });
    app.register(async (scope) => registerAdminRoutes(scope, services), { prefix: '/admin/api' });
    // Pages and /v/<hash>/… (cache-busted scripts); everything else below is revalidated on every load.
    // Site icon uploaded in the admin console (the URL carries its version, so it can be cached).
    app.get('/site-icon', async (_req, reply) => {
      const icon = services.branding.icon();
      if (!icon) return reply.header('Cache-Control', 'no-cache').sendFile('assets/favicon.svg');
      // An uploaded SVG could carry script: never let it run, even when opened directly.
      reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Cache-Control', 'public, max-age=86400');
      return reply.type(icon.mime).send(icon.data);
    });
    registerVersionedAssets(app, PUBLIC_DIR, () => ({ name: services.branding.name(), iconUrl: services.branding.iconUrl(), custom: Boolean(services.branding.icon()) }));
    app.register(fastifyStatic, {
      root: PUBLIC_DIR, prefix: '/', index: false, cacheControl: false,
    });
  }

  return app;
}
