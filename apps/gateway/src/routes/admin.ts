import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import {
  ApiKeyInputSchema,
  ExplainInputSchema,
  PolicyInputSchema,
  PolicyUpdateSchema,
  ResetInputSchema,
  TenantInputSchema,
} from '../domain/schemas.js';
import { AppError } from '../domain/types.js';
import { identityValue, limitKey } from '../policy/engine.js';
import type { Services } from '../services.js';

const IdParams = z.object({ id: z.uuid() });
const digest = (s: string) => createHash('sha256').update(s).digest();

export async function adminRoutes(app: FastifyInstance, opts: { config: Config; services: Services }) {
  const { config, services: s } = opts;
  const expected = digest(config.ADMIN_TOKEN);

  const tokenOf = (req: FastifyRequest): string | undefined => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) return auth.slice(7);
    // EventSource can't set headers, so the SSE stream also accepts ?token=.
    if (req.routeOptions.url === '/admin/stream') return (req.query as { token?: string }).token;
    return undefined;
  };

  app.addHook('onRequest', async (req) => {
    const token = tokenOf(req);
    if (!token || !timingSafeEqual(digest(token), expected)) {
      throw new AppError(401, 'unauthorized', 'admin token required');
    }
  });

  const actor = (req: FastifyRequest) => {
    const h = req.headers['x-admin-actor'];
    return typeof h === 'string' && /^[\w.@-]{1,64}$/.test(h) ? h : 'admin';
  };
  const params = (req: FastifyRequest) => IdParams.parse(req.params).id;

  // ------------------------------------------------------------- tenants
  app.get('/admin/tenants', () => s.repo.listTenants());
  app.post('/admin/tenants', async (req, reply) =>
    reply.code(201).send(await s.repo.createTenant(TenantInputSchema.parse(req.body), actor(req))),
  );
  app.get('/admin/tenants/:id', (req) => s.repo.getTenant(params(req)));
  app.delete('/admin/tenants/:id', async (req, reply) => {
    await s.repo.deleteTenant(params(req), actor(req));
    await Promise.all([s.bus.publish('keys'), s.bus.publish('policies')]);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------- api keys
  app.get('/admin/tenants/:id/keys', (req) => s.repo.listApiKeys(params(req)));
  app.post('/admin/tenants/:id/keys', async (req, reply) => {
    const { label } = ApiKeyInputSchema.parse(req.body ?? {});
    const created = await s.repo.createApiKey(params(req), label, actor(req));
    // The plaintext key is returned exactly once; only its hash is stored.
    return reply.code(201).send(created);
  });
  app.delete('/admin/keys/:id', async (req) => {
    const rec = await s.repo.revokeApiKey(params(req), actor(req));
    await s.bus.publish('keys');
    return rec;
  });

  // ------------------------------------------------------------- policies
  app.get('/admin/policies', () => s.repo.listPolicies());
  app.get('/admin/policies/:id', (req) => s.repo.getPolicy(params(req)));
  app.post('/admin/policies', async (req, reply) => {
    const input = PolicyInputSchema.parse(req.body);
    if (input.tenantId) await s.repo.getTenant(input.tenantId);
    const created = await s.repo.createPolicy(input, actor(req));
    await s.bus.publish('policies');
    return reply.code(201).send(created);
  });
  app.put('/admin/policies/:id', async (req) => {
    const updated = await s.repo.updatePolicy(params(req), PolicyUpdateSchema.parse(req.body), actor(req));
    await s.bus.publish('policies');
    return updated;
  });
  app.delete('/admin/policies/:id', async (req, reply) => {
    await s.repo.deletePolicy(params(req), actor(req));
    await s.bus.publish('policies');
    return reply.code(204).send();
  });
  app.post('/admin/policies/:id/reset', async (req) => {
    const policy = await s.repo.getPolicy(params(req));
    const { identity } = ResetInputSchema.parse(req.body);
    const keys = policy.limits.map((_, i) => limitKey(policy.id, i, identity));
    await s.store.reset(keys);
    return { reset: keys };
  });

  /** Dry run: which policies and quota keys would apply to a request. Consumes nothing. */
  app.post('/admin/explain', async (req) => {
    const input = ExplainInputSchema.parse(req.body);
    const resolved = input.apiKey ? await s.repo.resolveApiKey(input.apiKey) : null;
    if (input.apiKey && !resolved) throw new AppError(400, 'invalid_api_key', 'API key is invalid or revoked');
    const ctx = {
      method: input.method,
      path: input.path,
      ip: req.ip,
      headers: {},
      tenant: resolved?.tenant ?? null,
      keyId: resolved?.keyId ?? null,
    };
    return {
      tenant: resolved?.tenant ?? null,
      policies: s.policies.match(ctx.tenant?.id ?? null, ctx.method, ctx.path).map((p) => ({
        id: p.id,
        name: p.name,
        mode: p.mode,
        failMode: p.failMode,
        identity: identityValue(p.identity, ctx),
        limits: p.limits.map((spec, i) => ({ ...spec, key: limitKey(p.id, i, identityValue(p.identity, ctx)) })),
      })),
    };
  });

  // ------------------------------------------------------------- observability
  app.get('/admin/stats', async (req) => {
    const { minutes } = z.object({ minutes: z.coerce.number().int().min(1).max(180).default(15) }).parse(req.query);
    await s.metrics.flush();
    return { series: await s.metrics.series(minutes) };
  });

  app.get('/admin/audit', async (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) }).parse(req.query);
    return s.repo.auditLog(limit);
  });

  app.get('/admin/stream', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const send = () => {
      const payload = { recent: s.metrics.recent(60), policies: s.policies.all().length };
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    send();
    const timer = setInterval(send, 1000);
    req.raw.on('close', () => clearInterval(timer));
  });
}
