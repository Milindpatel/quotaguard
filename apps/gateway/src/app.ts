import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { LimitSpecError, type LimiterStore } from '@quotaguard/limiter';
import Fastify, { LogController, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { ZodError } from 'zod';
import type { Config } from './config.js';
import { AppError } from './domain/types.js';
import { adminRoutes } from './routes/admin.js';
import { gatewayRoutes } from './routes/gateway.js';
import { createServices, type Services } from './services.js';

export interface AppDeps {
  pool: Pool;
  redis: Redis;
  store: LimiterStore;
  logger?: FastifyServerOptions['logger'];
}

export async function buildApp(config: Config, deps: AppDeps): Promise<{ app: FastifyInstance; services: Services }> {
  const app = Fastify({
    logger: deps.logger ?? { level: config.LOG_LEVEL },
    trustProxy: config.TRUST_PROXY,
    // Per-request access logs are noise at gateway volumes; enable with LOG_LEVEL=debug.
    logController: new LogController({
      disableRequestLogging: config.LOG_LEVEL !== 'debug' && config.LOG_LEVEL !== 'trace',
    }),
  });
  const services = createServices(config, { ...deps, log: app.log });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'request validation failed',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (err instanceof AppError) return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    if (err instanceof LimitSpecError) return reply.code(400).send({ error: 'invalid_limit', message: err.message });
    const pgCode = (err as { code?: string }).code;
    if (pgCode === '23505') return reply.code(409).send({ error: 'conflict', message: 'resource already exists' });
    if (pgCode === '23503')
      return reply.code(400).send({ error: 'invalid_reference', message: 'referenced resource does not exist' });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'bad_request', message: (err as Error).message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal', message: 'internal server error' });
  });

  app.get('/healthz', () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    const checks = await Promise.allSettled([services.pool.query('SELECT 1'), services.redis.ping()]);
    const [db, redis] = checks.map((c) => (c.status === 'fulfilled' ? 'ok' : 'down'));
    const ok = db === 'ok' && redis === 'ok';
    return reply.code(ok ? 200 : 503).send({
      status: ok ? 'ready' : 'degraded',
      db,
      redis,
      policies: services.policies.all().length,
      policiesLoadedAt: services.policies.loadedAt,
    });
  });
  app.get('/metrics', (_req, reply) =>
    reply
      .type('text/plain; version=0.0.4')
      .send(services.metrics.prometheus({ quotaguard_policies_loaded: services.policies.all().length })),
  );

  const dashboardDir = config.DASHBOARD_DIR ?? fileURLToPath(new URL('../../dashboard/dist', import.meta.url));
  if (existsSync(dashboardDir)) {
    await app.register(fastifyStatic, { root: dashboardDir, prefix: '/dashboard/', decorateReply: false });
    app.get('/dashboard', (_req, reply) => reply.redirect('/dashboard/'));
  }

  await app.register(adminRoutes, { config, services });
  await app.register(gatewayRoutes, { config, services });

  app.addHook('onReady', async () => {
    await services.bus.start();
    await services.policies.start();
    services.metrics.start();
  });
  app.addHook('onClose', async () => {
    services.policies.stop();
    await services.metrics.stop();
    await services.bus.stop();
  });

  return { app, services };
}
