/**
 * Demo data: two tenants on different plans, a global per-IP safety net, a
 * fail-closed brute-force guard, and a shadow policy being trialled.
 * Idempotent: existing tenants/policies are left alone. Prints fresh API keys.
 */
import { Redis } from 'ioredis';
import pg from 'pg';
import { migrate } from './db/migrate.js';
import { loadDotEnv } from './config.js';
import { PolicyInputSchema, type PolicyInput } from './domain/schemas.js';
import { Repo } from './repo.js';

loadDotEnv();
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/quotaguard',
});
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379/0');
const repo = new Repo(pool);
const actor = 'seed';

try {
  await migrate(pool);
  const existingTenants = await repo.listTenants();
  const tenant = async (name: string, plan: 'free' | 'pro' | 'enterprise') =>
    existingTenants.find((t) => t.name === name) ?? (await repo.createTenant({ name, plan }, actor));

  const acme = await tenant('acme', 'pro');
  const globex = await tenant('globex', 'free');

  const existingPolicies = await repo.listPolicies();
  const policy = async (p: Partial<PolicyInput> & Pick<PolicyInput, 'name' | 'pathPattern' | 'limits'>) => {
    const input = PolicyInputSchema.parse(p);
    if (existingPolicies.some((e) => e.name === input.name && e.tenantId === input.tenantId)) return;
    await repo.createPolicy(input, actor);
  };

  await policy({
    name: 'global-per-ip',
    description: 'Safety net: every caller, per client IP',
    pathPattern: '/**',
    identity: 'ip',
    limits: [{ algorithm: 'sliding_window', limit: 600, windowMs: 60_000 }],
    priority: 1000,
  });
  await policy({
    name: 'login-bruteforce',
    description: 'Exact 5 attempts/min per IP on login; fail closed if Redis is down',
    methods: ['POST'],
    pathPattern: '/auth/login',
    identity: 'ip',
    limits: [{ algorithm: 'sliding_log', limit: 5, windowMs: 60_000 }],
    failMode: 'closed',
    priority: 10,
  });
  await policy({
    tenantId: acme.id,
    name: 'pro-api',
    description: 'Pro plan: 20 req/s with bursts of 40, and 5000/hour',
    pathPattern: '/api/**',
    identity: 'tenant',
    limits: [
      { algorithm: 'token_bucket', limit: 20, windowMs: 1000, burst: 40 },
      { algorithm: 'fixed_window', limit: 5000, windowMs: 3_600_000 },
    ],
    failMode: 'local',
  });
  await policy({
    tenantId: globex.id,
    name: 'free-api',
    description: 'Free plan: 5 req/s (burst 10) and 100/min, per API key',
    pathPattern: '/api/**',
    identity: 'api_key',
    limits: [
      { algorithm: 'gcra', limit: 5, windowMs: 1000, burst: 10 },
      { algorithm: 'sliding_window', limit: 100, windowMs: 60_000 },
    ],
  });
  await policy({
    tenantId: globex.id,
    name: 'free-api-proposed',
    description: 'Shadow trial of a tighter 3 req/s limit before rolling it out',
    pathPattern: '/api/**',
    identity: 'api_key',
    mode: 'shadow',
    limits: [{ algorithm: 'sliding_window', limit: 3, windowMs: 1000 }],
  });

  const acmeKey = await repo.createApiKey(acme.id, 'seed', actor);
  const globexKey = await repo.createApiKey(globex.id, 'seed', actor);
  await redis.publish('qg:invalidate', 'policies');

  console.log('Seeded tenants acme (pro) and globex (free). New API keys (shown once):');
  console.log(`  ACME_KEY=${acmeKey.key}`);
  console.log(`  GLOBEX_KEY=${globexKey.key}`);
} finally {
  await pool.end();
  await redis.quit();
}
