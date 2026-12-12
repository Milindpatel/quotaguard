import {
  checkFixedWindow,
  checkGcra,
  checkSlidingLog,
  checkSlidingWindow,
  checkTokenBucket,
  type Evaluation,
} from './algorithms.js';
import { combine, validateRequests } from './spec.js';
import type { ConsumeOptions, Decision, LimitRequest, LimiterStore, LimitResult, LimitSpec } from './types.js';

interface Entry {
  algorithm: LimitSpec['algorithm'];
  state: unknown;
  expiresAt: number;
}

export interface MemoryStoreOptions {
  clock?: () => number;
  /** Max keys kept before the oldest-expiring are evicted. */
  maxKeys?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCheck = (state: any, spec: LimitSpec, cost: number, now: number) => Evaluation<unknown>;

const CHECKS: Record<LimitSpec['algorithm'], AnyCheck> = {
  fixed_window: checkFixedWindow,
  sliding_window: checkSlidingWindow,
  sliding_log: checkSlidingLog,
  token_bucket: checkTokenBucket,
  gcra: checkGcra,
};

/**
 * Single-process store. Used for tests, local development without Redis, and
 * as the "local" degraded-mode fallback when Redis is unreachable.
 * JavaScript is single-threaded and consume() never awaits mid-evaluation, so
 * check-then-commit is atomic.
 */
export class MemoryStore implements LimiterStore {
  readonly name = 'memory';
  private readonly data = new Map<string, Entry>();
  private readonly clock: () => number;
  private readonly maxKeys: number;

  constructor(options: MemoryStoreOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.maxKeys = options.maxKeys ?? 100_000;
  }

  get size(): number {
    return this.data.size;
  }

  consume(requests: LimitRequest[], options: ConsumeOptions = {}): Promise<Decision> {
    try {
      return Promise.resolve(this.consumeSync(requests, options));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  consumeSync(requests: LimitRequest[], options: ConsumeOptions = {}): Decision {
    const cost = options.cost ?? 1;
    validateRequests(requests, cost);
    const now = options.now ?? this.clock();
    const wall = this.clock();

    const evals = requests.map((r) => {
      const entry = this.data.get(r.key);
      // State written by a different algorithm (policy changed) is discarded.
      const state = entry && entry.algorithm === r.spec.algorithm ? entry.state : undefined;
      return CHECKS[r.spec.algorithm](state, r.spec, cost, now);
    });
    const commit = evals.every((e) => e.allowed);

    const results: LimitResult[] = requests.map((r, i) => {
      const e = evals[i]!;
      if (commit) {
        this.data.delete(r.key); // re-insert to keep Map order ~ recency
        this.data.set(r.key, { algorithm: r.spec.algorithm, state: e.next, expiresAt: wall + e.ttlMs });
      }
      return {
        key: r.key,
        spec: r.spec,
        allowed: e.allowed,
        remaining: commit ? e.remainingAfter : e.remainingBefore,
        resetMs: commit ? e.resetAfter : e.resetBefore,
        retryAfterMs: e.retryAfterMs,
      };
    });
    if (commit) this.evict(wall);
    return combine(results);
  }

  reset(keys: string[]): Promise<void> {
    for (const k of keys) this.data.delete(k);
    return Promise.resolve();
  }

  private evict(wall: number): void {
    if (this.data.size <= this.maxKeys) return;
    for (const [k, e] of this.data) {
      if (e.expiresAt <= wall) this.data.delete(k);
    }
    // Still too big: drop least recently written.
    const it = this.data.keys();
    while (this.data.size > this.maxKeys) {
      const next = it.next();
      if (next.done) break;
      this.data.delete(next.value);
    }
  }
}
