import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Policy } from '../domain/types.js';
import type { Repo, ResolvedKey } from '../repo.js';
import { compilePattern, matchesPath, type CompiledPattern } from './matcher.js';

export interface CompiledPolicy extends Policy {
  compiled: CompiledPattern;
}

const CHANNEL = 'qg:invalidate';
type Topic = 'policies' | 'keys';

/**
 * Cross-instance cache invalidation over Redis pub/sub. Every replica holds a
 * compiled in-memory copy of all enabled policies (hot path does no I/O except
 * the single Redis EVALSHA). Admin writes publish an invalidation so all
 * replicas reload within milliseconds; a periodic refresh is the safety net if
 * a pub/sub message is ever lost.
 */
export class InvalidationBus {
  private sub?: Redis;
  private readonly handlers = new Map<Topic, (() => void | Promise<void>)[]>();

  constructor(
    private readonly redis: Redis,
    private readonly log: FastifyBaseLogger,
  ) {}

  on(topic: Topic, fn: () => void | Promise<void>): void {
    this.handlers.set(topic, [...(this.handlers.get(topic) ?? []), fn]);
  }

  async start(): Promise<void> {
    // The subscriber may queue SUBSCRIBE until connected, even if the main client fails fast.
    this.sub = this.redis.duplicate({ enableOfflineQueue: true });
    this.sub.on('message', (_channel: string, message: string) => {
      for (const fn of this.handlers.get(message as Topic) ?? []) {
        Promise.resolve(fn()).catch((err: unknown) => this.log.error({ err }, 'invalidation handler failed'));
      }
    });
    await this.sub.subscribe(CHANNEL);
  }

  async publish(topic: Topic): Promise<void> {
    await this.redis.publish(CHANNEL, topic);
  }

  async stop(): Promise<void> {
    await this.sub?.quit().catch(() => undefined);
  }
}

export class PolicyCache {
  private policies: CompiledPolicy[] = [];
  private timer?: NodeJS.Timeout;
  private loading?: Promise<void>;
  loadedAt = 0;
  generation = 0;

  constructor(
    private readonly repo: Repo,
    private readonly log: FastifyBaseLogger,
    private readonly refreshMs: number,
  ) {}

  async start(): Promise<void> {
    await this.reload();
    this.timer = setInterval(() => {
      this.reload().catch((err: unknown) => this.log.error({ err }, 'periodic policy refresh failed'));
    }, this.refreshMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Coalesces concurrent reloads; on failure the last good snapshot stays active. */
  reload(): Promise<void> {
    this.loading ??= (async () => {
      try {
        const rows = await this.repo.listPolicies({ enabledOnly: true });
        this.policies = rows.map((p) => ({ ...p, compiled: compilePattern(p.pathPattern) }));
        this.loadedAt = Date.now();
        this.generation++;
        this.log.debug({ count: rows.length }, 'policies loaded');
      } finally {
        this.loading = undefined;
      }
    })();
    return this.loading;
  }

  all(): readonly CompiledPolicy[] {
    return this.policies;
  }

  /** Global policies plus the tenant's own, matching method and path, by priority then specificity. */
  match(tenantId: string | null, method: string, path: string): CompiledPolicy[] {
    return this.policies
      .filter(
        (p) =>
          (p.tenantId === null || p.tenantId === tenantId) &&
          (p.methods.length === 0 || p.methods.includes(method)) &&
          matchesPath(p.compiled, path),
      )
      .sort((a, b) => a.priority - b.priority || b.compiled.specificity - a.compiled.specificity);
  }
}

/** Short-TTL cache of API key → tenant, so authentication is not a DB query per request. */
export class ApiKeyCache {
  private readonly entries = new Map<string, { value: ResolvedKey | null; expires: number }>();

  constructor(
    private readonly repo: Repo,
    private readonly ttlMs = 30_000,
    private readonly maxEntries = 10_000,
  ) {}

  async resolve(plaintext: string): Promise<ResolvedKey | null> {
    const now = Date.now();
    const hit = this.entries.get(plaintext);
    if (hit && hit.expires > now) return hit.value;
    const value = await this.repo.resolveApiKey(plaintext);
    if (this.entries.size >= this.maxEntries) this.entries.clear();
    // Negative results are cached briefly to blunt key-guessing floods.
    this.entries.set(plaintext, { value, expires: now + (value ? this.ttlMs : 5_000) });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}
