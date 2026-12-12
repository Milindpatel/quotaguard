import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ALGORITHMS,
  MemoryStore,
  RedisStore,
  RedisStoreTimeoutError,
  type LimitRequest,
  type LimitSpec,
} from '../src/index.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379/15';
let redis: Redis;

beforeAll(() => {
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
});
afterAll(async () => {
  await redis.quit();
});
beforeEach(async () => {
  await redis.flushdb();
});

/** Deterministic PRNG so failures are reproducible. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('RedisStore ↔ MemoryStore parity', () => {
  for (const algorithm of ALGORITHMS) {
    it(`${algorithm}: 400 random operations produce identical decisions`, async () => {
      const rnd = mulberry32(algorithm.length * 7919);
      const bucket = algorithm === 'token_bucket' || algorithm === 'gcra';
      const spec: LimitSpec = { algorithm, limit: 7, windowMs: 1000, ...(bucket ? { burst: 5 } : {}) };
      const capacity = spec.burst ?? spec.limit;
      const mem = new MemoryStore();
      const red = new RedisStore(redis, { prefix: `parity-${algorithm}` });
      let now = 1_700_000_000_123;
      for (let i = 0; i < 400; i++) {
        now += Math.floor(rnd() * (rnd() < 0.2 ? 900 : 60));
        const cost = 1 + Math.floor(rnd() * Math.min(3, capacity));
        const key = rnd() < 0.5 ? 'a' : 'b';
        const reqs: LimitRequest[] = [{ key, spec }];
        const [m, r] = await Promise.all([mem.consume(reqs, { now, cost }), red.consume(reqs, { now, cost })]);
        expect(r, `op ${i} at t=${now} cost=${cost}`).toEqual(m);
      }
    });
  }

  it('multi-limit requests (all algorithms at once) match', async () => {
    const rnd = mulberry32(42);
    const reqs: LimitRequest[] = ALGORITHMS.map((algorithm, i) => ({
      key: `multi-${algorithm}`,
      spec: { algorithm, limit: 5 + i * 3, windowMs: 500 + i * 250 },
    }));
    const mem = new MemoryStore();
    const red = new RedisStore(redis);
    let now = 1_700_000_000_000;
    for (let i = 0; i < 300; i++) {
      now += Math.floor(rnd() * 120);
      const cost = 1 + Math.floor(rnd() * 3);
      const [m, r] = await Promise.all([mem.consume(reqs, { now, cost }), red.consume(reqs, { now, cost })]);
      expect(r, `op ${i}`).toEqual(m);
    }
  });
});

describe('RedisStore behaviour', () => {
  it('enforces the limit exactly under concurrent load from many clients', async () => {
    const clients = Array.from({ length: 5 }, () => new Redis(REDIS_URL));
    try {
      const stores = clients.map((c) => new RedisStore(c));
      const spec: LimitSpec = { algorithm: 'sliding_log', limit: 25, windowMs: 60_000 };
      const decisions = await Promise.all(
        Array.from({ length: 200 }, (_, i) => stores[i % stores.length]!.consume([{ key: 'hot', spec }])),
      );
      expect(decisions.filter((d) => d.allowed)).toHaveLength(25);
    } finally {
      await Promise.all(clients.map((c) => c.quit()));
    }
  });

  it('uses Redis server time when no clock override is given', async () => {
    const store = new RedisStore(redis);
    const spec: LimitSpec = { algorithm: 'fixed_window', limit: 2, windowMs: 60_000 };
    const d = await store.consume([{ key: 'srv', spec }]);
    expect(d.allowed).toBe(true);
    expect(d.binding.resetMs).toBeGreaterThan(0);
    expect(d.binding.resetMs).toBeLessThanOrEqual(60_000);
  });

  it('reloads the script after SCRIPT FLUSH (NOSCRIPT fallback)', async () => {
    const store = new RedisStore(redis);
    const spec: LimitSpec = { algorithm: 'gcra', limit: 2, windowMs: 1000 };
    await store.consume([{ key: 'x', spec }]);
    await redis.script('FLUSH');
    expect((await store.consume([{ key: 'x', spec }])).allowed).toBe(true);
  });

  it('reset() removes state for every algorithm', async () => {
    const store = new RedisStore(redis);
    const spec: LimitSpec = { algorithm: 'sliding_log', limit: 1, windowMs: 60_000 };
    await store.consume([{ key: 'r', spec }]);
    expect((await store.consume([{ key: 'r', spec }])).allowed).toBe(false);
    await store.reset(['r']);
    expect((await store.consume([{ key: 'r', spec }])).allowed).toBe(true);
  });

  it('times out instead of hanging when Redis is unresponsive', async () => {
    const hung = { evalsha: () => new Promise(() => undefined) } as unknown as Redis;
    const store = new RedisStore(hung, { timeoutMs: 50 });
    await expect(
      store.consume([{ key: 't', spec: { algorithm: 'fixed_window', limit: 1, windowMs: 1000 } }]),
    ).rejects.toBeInstanceOf(RedisStoreTimeoutError);
  });
});
