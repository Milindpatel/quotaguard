/**
 * Micro-benchmark of the Redis store: decisions/sec and latency percentiles for
 * single- and multi-limit requests. Usage: npm run bench [-- --requests 20000 --concurrency 64]
 */
import { parseArgs } from 'node:util';
import { RedisStore, type LimitRequest } from '@quotaguard/limiter';
import { Redis } from 'ioredis';

const { values } = parseArgs({
  options: {
    requests: { type: 'string', default: '20000' },
    concurrency: { type: 'string', default: '64' },
  },
});
const total = Number(values.requests);
const concurrency = Number(values.concurrency);
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379/13');
const store = new RedisStore(redis, { timeoutMs: 5000 });

async function run(label: string, make: (i: number) => LimitRequest[]) {
  await redis.flushdb();
  const lat: number[] = [];
  let next = 0;
  let allowed = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < total) {
        const i = next++;
        const s = performance.now();
        const d = await store.consume(make(i));
        lat.push(performance.now() - s);
        if (d.allowed) allowed++;
      }
    }),
  );
  const secs = (performance.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  const p = (q: number) => lat[Math.min(lat.length - 1, Math.floor(q * lat.length))]!.toFixed(2);
  console.log(
    `${label.padEnd(34)} ${Math.round(total / secs)
      .toString()
      .padStart(7)} decisions/s   p50 ${p(0.5)}ms  p99 ${p(0.99)}ms   allowed ${allowed}`,
  );
}

const users = 1000;
console.log(`requests=${total} concurrency=${concurrency} distinct callers=${users}\n`);
await run('token_bucket (1 limit)', (i) => [
  { key: `u${i % users}`, spec: { algorithm: 'token_bucket', limit: 10, windowMs: 1000, burst: 20 } },
]);
await run('gcra (1 limit)', (i) => [{ key: `u${i % users}`, spec: { algorithm: 'gcra', limit: 10, windowMs: 1000 } }]);
await run('sliding_log (1 limit)', (i) => [
  { key: `u${i % users}`, spec: { algorithm: 'sliding_log', limit: 10, windowMs: 1000 } },
]);
await run('3 limits, atomic (bucket+sw+fixed)', (i) => [
  { key: `a${i % users}`, spec: { algorithm: 'token_bucket', limit: 10, windowMs: 1000, burst: 20 } },
  { key: `b${i % users}`, spec: { algorithm: 'sliding_window', limit: 100, windowMs: 60_000 } },
  { key: `c${i % users}`, spec: { algorithm: 'fixed_window', limit: 5000, windowMs: 3_600_000 } },
]);
await redis.quit();
