import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import { forward } from '../http/proxy.js';
import type { MetricOutcome } from '../metrics.js';
import type { Services } from '../services.js';

export function extractApiKey(req: FastifyRequest): string | undefined {
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer qg_')) return auth.slice('Bearer '.length);
  return undefined;
}

export async function gatewayRoutes(app: FastifyInstance, opts: { config: Config; services: Services }) {
  const { config, services } = opts;

  // Bodies are forwarded untouched: accept any content type as a raw buffer.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const apiKey = extractApiKey(req);
    let resolved = null;
    if (apiKey) {
      resolved = await services.keys.resolve(apiKey);
      if (!resolved)
        return reply.code(401).send({ error: 'invalid_api_key', message: 'API key is invalid or revoked' });
    } else if (config.REQUIRE_API_KEY) {
      return reply.code(401).send({ error: 'missing_api_key', message: 'send your key in the X-API-Key header' });
    }

    const path = req.url.split('?')[0]!;
    const d = await services.engine.decide({
      method: req.method,
      path,
      ip: req.ip,
      headers: req.headers,
      tenant: resolved?.tenant ?? null,
      keyId: resolved?.keyId ?? null,
    });

    const outcomes: MetricOutcome[] = [d.matched.length === 0 ? 'unmatched' : d.outcome];
    if (d.shadowDenied.length > 0) outcomes.push('shadow_denied');
    services.metrics.record({
      tenant: resolved?.tenant.name ?? 'anonymous',
      outcomes,
      latencyMs: d.latencyMs,
      degraded: d.degraded,
    });

    reply.headers(d.headers);
    if (d.outcome === 'denied') {
      const b = d.decision!.binding;
      return reply.code(429).send({
        error: 'rate_limited',
        message: 'Too many requests',
        retryAfterMs: d.decision!.retryAfterMs,
        limit: { algorithm: b.spec.algorithm, limit: b.spec.limit, windowMs: b.spec.windowMs },
      });
    }
    if (d.outcome === 'unavailable') {
      return reply.code(503).send({ error: 'limiter_unavailable', message: 'rate limiter unavailable (fail-closed)' });
    }
    return forward(req, reply, resolved?.tenant ?? null, {
      upstreamUrl: config.UPSTREAM_URL,
      timeoutMs: config.UPSTREAM_TIMEOUT_MS,
    });
  };

  app.all('/', handler);
  app.all('/*', handler);
}
