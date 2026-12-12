import type { LimiterStore } from '@quotaguard/limiter';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { Metrics } from './metrics.js';
import { ApiKeyCache, InvalidationBus, PolicyCache } from './policy/cache.js';
import { DecisionEngine } from './policy/engine.js';
import { Repo } from './repo.js';

export interface Services {
  pool: Pool;
  redis: Redis;
  repo: Repo;
  store: LimiterStore;
  policies: PolicyCache;
  keys: ApiKeyCache;
  bus: InvalidationBus;
  engine: DecisionEngine;
  metrics: Metrics;
}

export function createServices(
  config: Config,
  deps: { pool: Pool; redis: Redis; store: LimiterStore; log: FastifyBaseLogger },
): Services {
  const repo = new Repo(deps.pool);
  const policies = new PolicyCache(repo, deps.log, config.POLICY_REFRESH_MS);
  const keys = new ApiKeyCache(repo);
  const bus = new InvalidationBus(deps.redis, deps.log);
  const metrics = new Metrics(deps.redis, deps.log);
  const engine = new DecisionEngine(policies, deps.store, {
    onStoreError: (err) => {
      metrics.storeErrors++;
      deps.log.warn({ err }, 'limiter store error; applying fail mode');
    },
  });
  bus.on('policies', () => policies.reload());
  bus.on('keys', () => keys.clear());
  return { ...deps, repo, policies, keys, bus, engine, metrics };
}
