import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RedisStore, type LimiterStore } from '@quotaguard/limiter';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/quotaguard_test';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379/14';
const ADMIN_TOKEN = 'test-admin-token-123456';
const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };

let pool: pg.Pool;
let redis: Redis;
const apps: FastifyInstance[] = [];

function config(over: Partial<Record<string, string>> = {}): Config {
  return loadConfig({ DATABASE_URL, REDIS_URL, ADMIN_TOKEN, LOG_LEVEL: 'silent', ...over });
}

async function start(over: Partial<Record<string, string>> = {}, store?: LimiterStore) {
  const { app, services } = await buildApp(config(over), {
    pool,
    redis,
    store: store ?? new RedisStore(redis),
    logger: false,
  });
  await app.ready();
  apps.push(app);
  return { app, services };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  redis = new Redis(REDIS_URL);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
});

afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await pool.end();
  await redis.quit();
});

beforeEach(async () => {
  await pool.query('TRUNCATE tenants, policies, audit_log CASCADE');
  await redis.flushdb();
});

async function setupTenant(app: FastifyInstance, name = 'acme') {
  const t = await app.inject({ method: 'POST', url: '/admin/tenants', headers: auth, payload: { name, plan: 'pro' } });
  expect(t.statusCode).toBe(201);
  const k = await app.inject({ method: 'POST', url: `/admin/tenants/${t.json().id}/keys`, headers: auth, payload: {} });
  expect(k.statusCode).toBe(201);
  return { tenant: t.json(), key: k.json().key as string, keyId: k.json().record.id as string };
}

async function createPolicy(app: FastifyInstance, body: object) {
  const r = await app.inject({ method: 'POST', url: '/admin/policies', headers: auth, payload: body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}

/** Admin writes publish an invalidation; wait until this instance has reloaded. */
async function waitFor(cond: () => boolean | Promise<boolean>, ms = 2000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('admin API', () => {
  it('requires the admin token', async () => {
    const { app } = await start();
    expect((await app.inject({ method: 'GET', url: '/admin/policies' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/admin/policies', headers: { authorization: 'Bearer nope' } }))
        .statusCode,
    ).toBe(401);
  });

  it('validates input with field-level errors', async () => {
    const { app } = await start();
    const r = await app.inject({
      method: 'POST',
      url: '/admin/policies',
      headers: auth,
      payload: { name: 'x', pathPattern: 'nope', limits: [] },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().issues.map((i: { path: string }) => i.path)).toEqual(
      expect.arrayContaining(['pathPattern', 'limits']),
    );
  });

  it('rejects duplicate tenant names with 409', async () => {
    const { app } = await start();
    await setupTenant(app, 'dupe');
    const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: auth, payload: { name: 'dupe' } });
    expect(r.statusCode).toBe(409);
  });

  it('uses optimistic concurrency on policy updates and writes an audit trail', async () => {
    const { app } = await start();
    const p = await createPolicy(app, {
      name: 'v',
      pathPattern: '/x',
      limits: [{ algorithm: 'gcra', limit: 5, windowMs: 1000 }],
    });
    const body = { ...p, description: 'edited', version: 1 };
    delete body.tenantId;
    for (const k of ['id', 'createdAt', 'updatedAt']) delete body[k];
    const ok = await app.inject({ method: 'PUT', url: `/admin/policies/${p.id}`, headers: auth, payload: body });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().version).toBe(2);
    const stale = await app.inject({ method: 'PUT', url: `/admin/policies/${p.id}`, headers: auth, payload: body });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('version_conflict');

    const audit = await app.inject({ method: 'GET', url: '/admin/audit', headers: { ...auth } });
    const actions = audit.json().map((a: { action: string; entity: string }) => `${a.action}:${a.entity}`);
    expect(actions.slice(0, 2)).toEqual(['update:policy', 'create:policy']);
  });

  it('explains which policies apply without consuming quota', async () => {
    const { app } = await start();
    const { tenant, key } = await setupTenant(app);
    await createPolicy(app, {
      tenantId: tenant.id,
      name: 'api',
      pathPattern: '/api/**',
      identity: 'tenant',
      limits: [{ algorithm: 'fixed_window', limit: 1, windowMs: 60_000 }],
    });
    await createPolicy(app, {
      name: 'other',
      pathPattern: '/other',
      limits: [{ algorithm: 'gcra', limit: 1, windowMs: 1000 }],
    });
    for (let i = 0; i < 3; i++) {
      const r = await app.inject({
        method: 'POST',
        url: '/admin/explain',
        headers: auth,
        payload: { method: 'GET', path: '/api/x', apiKey: key },
      });
      expect(r.json().policies.map((p: { name: string }) => p.name)).toEqual(['api']);
      expect(r.json().policies[0].identity).toBe(`tenant:${tenant.id}`);
    }
  });
});

describe('gateway enforcement', () => {
  it('proxies allowed requests, returns 429 with headers when exhausted', async () => {
    const { app } = await start();
    const { tenant, key } = await setupTenant(app);
    await createPolicy(app, {
      tenantId: tenant.id,
      name: 'api',
      pathPattern: '/api/**',
      limits: [{ algorithm: 'sliding_log', limit: 3, windowMs: 60_000 }],
    });
    await waitFor(async () => (await app.inject({ method: 'GET', url: '/readyz' })).json().policies === 1);

    const codes = [];
    let last;
    for (let i = 0; i < 4; i++) {
      last = await app.inject({ method: 'GET', url: '/api/items?x=1', headers: { 'x-api-key': key } });
      codes.push(last.statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 429]);
    expect(last!.headers['retry-after']).toBeDefined();
    expect(last!.headers.ratelimit).toMatch(/^"api";r=0;t=\d+$/);
    expect(last!.json()).toMatchObject({ error: 'rate_limited', limit: { algorithm: 'sliding_log', limit: 3 } });

    // Other paths and other tenants are unaffected.
    expect(
      (await app.inject({ method: 'GET', url: '/health-of-upstream', headers: { 'x-api-key': key } })).statusCode,
    ).toBe(200);
    const other = await setupTenant(app, 'globex');
    expect(
      (await app.inject({ method: 'GET', url: '/api/items', headers: { 'x-api-key': other.key } })).statusCode,
    ).toBe(200);
  });

  it('rejects unknown or revoked keys', async () => {
    const { app } = await start();
    const { key, keyId } = await setupTenant(app);
    expect(
      (await app.inject({ method: 'GET', url: '/api', headers: { 'x-api-key': 'qg_bogus_key' } })).statusCode,
    ).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api', headers: { 'x-api-key': key } })).statusCode).toBe(200);
    await app.inject({ method: 'DELETE', url: `/admin/keys/${keyId}`, headers: auth });
    await waitFor(
      async () => (await app.inject({ method: 'GET', url: '/api', headers: { 'x-api-key': key } })).statusCode === 401,
    );
  });

  it('requires a key when REQUIRE_API_KEY is set', async () => {
    const { app } = await start({ REQUIRE_API_KEY: 'true' });
    expect((await app.inject({ method: 'GET', url: '/api' })).statusCode).toBe(401);
  });

  it('shares quotas across gateway replicas and propagates policy changes via pub/sub', async () => {
    const a = await start();
    const b = await start();
    const { tenant, key } = await setupTenant(a.app);
    const p = await createPolicy(a.app, {
      tenantId: tenant.id,
      name: 'shared',
      pathPattern: '/**',
      identity: 'tenant',
      limits: [{ algorithm: 'token_bucket', limit: 4, windowMs: 60_000 }],
    });
    // Replica B never saw the admin write directly; it learns about it via Redis pub/sub.
    await waitFor(() => b.services.policies.all().some((x) => x.id === p.id));

    const hit = (app: FastifyInstance) => app.inject({ method: 'GET', url: '/v', headers: { 'x-api-key': key } });
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await hit(i % 2 ? b.app : a.app)).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 429, 429]);

    // Disable the policy on B; A picks it up.
    const body = { ...p, enabled: false };
    for (const k of ['id', 'tenantId', 'createdAt', 'updatedAt']) delete body[k];
    await b.app.inject({ method: 'PUT', url: `/admin/policies/${p.id}`, headers: auth, payload: body });
    await waitFor(() => a.services.policies.all().length === 0);
    expect((await hit(a.app)).statusCode).toBe(200);
  });

  it('admin reset restores a caller quota', async () => {
    const { app } = await start();
    const p = await createPolicy(app, {
      name: 'ip',
      pathPattern: '/r',
      identity: 'ip',
      limits: [{ algorithm: 'fixed_window', limit: 1, windowMs: 60_000 }],
    });
    await waitFor(async () => (await app.inject({ method: 'GET', url: '/readyz' })).json().policies === 1);
    expect((await app.inject({ method: 'GET', url: '/r' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/r' })).statusCode).toBe(429);
    const r = await app.inject({
      method: 'POST',
      url: `/admin/policies/${p.id}/reset`,
      headers: auth,
      payload: { identity: 'ip:127.0.0.1' },
    });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/r' })).statusCode).toBe(200);
  });

  it('records shadow denials and aggregates cluster stats', async () => {
    const { app } = await start();
    const { tenant, key } = await setupTenant(app);
    await createPolicy(app, {
      tenantId: tenant.id,
      name: 'trial',
      mode: 'shadow',
      pathPattern: '/**',
      limits: [{ algorithm: 'fixed_window', limit: 1, windowMs: 60_000 }],
    });
    await waitFor(async () => (await app.inject({ method: 'GET', url: '/readyz' })).json().policies === 1);
    for (let i = 0; i < 3; i++) {
      expect((await app.inject({ method: 'GET', url: '/s', headers: { 'x-api-key': key } })).statusCode).toBe(200);
    }
    const stats = (await app.inject({ method: 'GET', url: '/admin/stats?minutes=2', headers: auth })).json();
    const last = stats.series.at(-1);
    expect(last.totals).toMatchObject({ allowed: 3, shadow_denied: 2 });
    expect(last.byTenant.acme).toMatchObject({ allowed: 3, shadow_denied: 2 });

    const prom = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    expect(prom).toContain('quotaguard_decisions_total{outcome="allowed",degraded="false"} 3');
  });

  it('fail-closed policies return 503 when the limiter store is down', async () => {
    const broken: LimiterStore = { name: 'x', consume: () => Promise.reject(new Error('down')), reset: async () => {} };
    const { app } = await start({}, broken);
    await createPolicy(app, {
      name: 'login',
      methods: ['POST'],
      pathPattern: '/auth/login',
      identity: 'ip',
      failMode: 'closed',
      limits: [{ algorithm: 'sliding_log', limit: 5, windowMs: 60_000 }],
    });
    await waitFor(async () => (await app.inject({ method: 'GET', url: '/readyz' })).json().policies === 1);
    const r = await app.inject({ method: 'POST', url: '/auth/login', payload: { u: 'a' } });
    expect(r.statusCode).toBe(503);
    expect(r.headers['x-quotaguard-degraded']).toBe('closed');
    // GET is not covered by the policy and passes.
    expect((await app.inject({ method: 'GET', url: '/auth/login' })).statusCode).toBe(200);
  });
});

describe('reverse proxy', () => {
  let upstream: Server;
  let upstreamUrl: string;
  const seen: { method?: string; url?: string; headers: Record<string, unknown>; body: string }[] = [];

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        if (req.url === '/slow') return void setTimeout(() => res.end('late'), 500);
        res.writeHead(201, { 'content-type': 'text/plain', 'x-upstream': 'yes' });
        res.end('created');
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => upstream.close(() => r())));

  it('forwards method, path, query, body and headers; strips the API key', async () => {
    const { app } = await start({ UPSTREAM_URL: upstreamUrl });
    const { key } = await setupTenant(app);
    const r = await app.inject({
      method: 'POST',
      url: '/orders?id=7',
      headers: { 'x-api-key': key, 'content-type': 'application/xml', 'x-custom': 'c' },
      payload: '<order qty="2"/>',
    });
    expect(r.statusCode).toBe(201);
    expect(r.body).toBe('created');
    expect(r.headers['x-upstream']).toBe('yes');
    const got = seen.at(-1)!;
    expect(got).toMatchObject({ method: 'POST', url: '/orders?id=7', body: '<order qty="2"/>' });
    expect(got.headers['x-custom']).toBe('c');
    expect(got.headers['x-quotaguard-tenant']).toBe('acme');
    expect(got.headers['x-api-key']).toBeUndefined();
  });

  it('maps upstream timeouts to 504 and connection failures to 502', async () => {
    const slow = await start({ UPSTREAM_URL: upstreamUrl, UPSTREAM_TIMEOUT_MS: '100' });
    expect((await slow.app.inject({ method: 'GET', url: '/slow' })).statusCode).toBe(504);
    const dead = await start({ UPSTREAM_URL: 'http://127.0.0.1:9' });
    expect((await dead.app.inject({ method: 'GET', url: '/x' })).statusCode).toBe(502);
  });
});
