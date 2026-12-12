import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { CONSUME_LUA } from './lua.js';
import { combine, validateRequests } from './spec.js';
import { ALGORITHMS, type ConsumeOptions, type Decision, type LimitRequest, type LimiterStore } from './types.js';

export interface RedisStoreOptions {
  /** Key namespace (default "qg"). */
  prefix?: string;
  /**
   * Use Redis server TIME as the clock (default true). This keeps every gateway
   * instance on one clock, so instance clock skew can't loosen a limit.
   */
  useServerTime?: boolean;
  /** Abort a consume after this many ms (default 250). Callers apply their fail mode. */
  timeoutMs?: number;
}

export class RedisStoreTimeoutError extends Error {
  override name = 'RedisStoreTimeoutError';
}

/**
 * Distributed store: one EVALSHA per request evaluates and commits all limits
 * atomically, so N gateway replicas share exact quotas with a single round trip.
 */
export class RedisStore implements LimiterStore {
  readonly name = 'redis';
  private readonly prefix: string;
  private readonly useServerTime: boolean;
  private readonly timeoutMs: number;
  private readonly sha = createHash('sha1').update(CONSUME_LUA).digest('hex');

  constructor(
    private readonly redis: Redis,
    options: RedisStoreOptions = {},
  ) {
    this.prefix = options.prefix ?? 'qg';
    this.useServerTime = options.useServerTime ?? true;
    this.timeoutMs = options.timeoutMs ?? 250;
  }

  private stateKey(key: string, algorithm: string): string {
    return `${this.prefix}:{${key}}:${algorithm}`;
  }

  async consume(requests: LimitRequest[], options: ConsumeOptions = {}): Promise<Decision> {
    const cost = options.cost ?? 1;
    validateRequests(requests, cost);
    const now = options.now ?? (this.useServerTime ? -1 : Date.now());

    const keys: string[] = [];
    const argv: (string | number)[] = [now, cost, requests.length];
    for (const r of requests) {
      const k = this.stateKey(r.key, r.spec.algorithm);
      keys.push(k, `${k}:seq`);
      argv.push(r.spec.algorithm, r.spec.limit, r.spec.windowMs, r.spec.burst ?? 0);
    }

    const raw = await this.withTimeout(this.evalScript(keys, argv));
    const results = requests.map((r, i) => {
      const o = 2 + i * 4;
      return {
        key: r.key,
        spec: r.spec,
        allowed: raw[o] === 1,
        remaining: raw[o + 1]!,
        resetMs: raw[o + 2]!,
        retryAfterMs: raw[o + 3]!,
      };
    });
    return combine(results);
  }

  async reset(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const all = keys.flatMap((k) =>
      ALGORITHMS.flatMap((a) => {
        const sk = this.stateKey(k, a);
        return [sk, `${sk}:seq`];
      }),
    );
    // Keys may live in different cluster slots, so delete one by one in a pipeline.
    const pipe = this.redis.pipeline();
    for (const k of all) pipe.del(k);
    await pipe.exec();
  }

  private async evalScript(keys: string[], argv: (string | number)[]): Promise<number[]> {
    try {
      return (await this.redis.evalsha(this.sha, keys.length, ...keys, ...argv)) as number[];
    } catch (err) {
      if (err instanceof Error && err.message.includes('NOSCRIPT')) {
        return (await this.redis.eval(CONSUME_LUA, keys.length, ...keys, ...argv)) as number[];
      }
      throw err;
    }
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new RedisStoreTimeoutError(`redis consume exceeded ${this.timeoutMs}ms`)),
        this.timeoutMs,
      );
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }
}
