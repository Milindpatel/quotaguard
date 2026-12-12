import { RedisStore } from '@quotaguard/limiter';
import { Redis } from 'ioredis';
import pg from 'pg';
import { buildApp } from './app.js';
import { loadConfig, loadDotEnv } from './config.js';
import { migrate } from './db/migrate.js';

loadDotEnv();
const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
redis.on('error', () => undefined); // surfaced via fail modes, /readyz and store error metrics
// The hot path fails fast (no offline queue), so wait for the first connection before serving.
await new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`could not connect to Redis at ${config.REDIS_URL}`)), 15_000);
  redis.once('ready', () => {
    clearTimeout(timer);
    resolve();
  });
});

await migrate(pool);
const store = new RedisStore(redis, { timeoutMs: config.REDIS_TIMEOUT_MS });
const { app } = await buildApp(config, { pool, redis, store });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await Promise.allSettled([pool.end(), redis.quit()]);
  process.exit(0);
};
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: config.PORT, host: config.HOST });
app.log.info(`upstream: ${config.UPSTREAM_URL || 'built-in mock'}; dashboard: /dashboard/`);
