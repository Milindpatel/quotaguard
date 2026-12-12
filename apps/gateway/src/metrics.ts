import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';

export type MetricOutcome = 'allowed' | 'denied' | 'unavailable' | 'shadow_denied' | 'unmatched';
export const OUTCOMES: MetricOutcome[] = ['allowed', 'denied', 'unavailable', 'shadow_denied', 'unmatched'];

const LATENCY_BUCKETS_MS = [0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 250];
const STATS_TTL_S = 3 * 3600;

export interface DecisionEvent {
  tenant: string; // tenant name or "anonymous"
  outcomes: MetricOutcome[];
  latencyMs: number;
  degraded: boolean;
}

export interface MinutePoint {
  minute: number; // epoch ms of minute start
  totals: Record<MetricOutcome, number>;
  byTenant: Record<string, Partial<Record<MetricOutcome, number>>>;
}

const zero = (): Record<MetricOutcome, number> =>
  Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<MetricOutcome, number>;

/**
 * Three views of the same events:
 *  - Prometheus counters/histogram (per instance, scraped at /metrics)
 *  - Cluster-wide per-minute aggregates in Redis, written in batches once per
 *    second (one pipeline per flush, never one write per request)
 *  - A per-second ring buffer for the live dashboard stream (per instance)
 */
export class Metrics {
  private readonly counters = new Map<string, number>();
  private readonly latency = new Array<number>(LATENCY_BUCKETS_MS.length + 1).fill(0);
  private latencySum = 0;
  private latencyCount = 0;
  storeErrors = 0;

  private pending = new Map<string, number>(); // "minute|field" -> increment
  private flushTimer?: NodeJS.Timeout;

  private readonly live: { second: number; counts: Record<MetricOutcome, number> }[] = [];

  constructor(
    private readonly redis: Redis,
    private readonly log: FastifyBaseLogger,
    private readonly prefix = 'qg:stats',
  ) {}

  start(flushMs = 1000): void {
    this.flushTimer = setInterval(() => void this.flush(), flushMs);
    this.flushTimer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.flushTimer);
    await this.flush();
  }

  record(e: DecisionEvent, now = Date.now()): void {
    for (const o of e.outcomes) {
      const k = `${o}|${e.degraded ? 1 : 0}`;
      this.counters.set(k, (this.counters.get(k) ?? 0) + 1);
    }
    const idx = LATENCY_BUCKETS_MS.findIndex((b) => e.latencyMs <= b);
    this.latency[idx === -1 ? LATENCY_BUCKETS_MS.length : idx]!++;
    this.latencySum += e.latencyMs;
    this.latencyCount++;

    const minute = Math.floor(now / 60_000) * 60_000;
    for (const o of e.outcomes) {
      for (const field of [`*|${o}`, `${e.tenant}|${o}`]) {
        const k = `${minute}|${field}`;
        this.pending.set(k, (this.pending.get(k) ?? 0) + 1);
      }
    }

    const second = Math.floor(now / 1000);
    let slot = this.live[this.live.length - 1];
    if (!slot || slot.second !== second) {
      slot = { second, counts: zero() };
      this.live.push(slot);
      while (this.live.length > 120) this.live.shift();
    }
    for (const o of e.outcomes) slot.counts[o]++;
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = this.pending;
    this.pending = new Map();
    const pipe = this.redis.pipeline();
    const minutes = new Set<string>();
    for (const [k, inc] of batch) {
      const [minute, ...field] = k.split('|');
      pipe.hincrby(`${this.prefix}:${minute}`, field.join('|'), inc);
      minutes.add(minute!);
    }
    for (const m of minutes) pipe.expire(`${this.prefix}:${m}`, STATS_TTL_S);
    try {
      await pipe.exec();
    } catch (err) {
      this.log.warn({ err }, 'metrics flush failed; dropping batch');
    }
  }

  /** Cluster-wide per-minute series for the last `minutes` minutes (oldest first). */
  async series(minutes: number, now = Date.now()): Promise<MinutePoint[]> {
    const end = Math.floor(now / 60_000) * 60_000;
    const mins = Array.from({ length: minutes }, (_, i) => end - (minutes - 1 - i) * 60_000);
    const pipe = this.redis.pipeline();
    for (const m of mins) pipe.hgetall(`${this.prefix}:${m}`);
    const res = (await pipe.exec()) ?? [];
    return mins.map((minute, i) => {
      const hash = (res[i]?.[1] ?? {}) as Record<string, string>;
      const point: MinutePoint = { minute, totals: zero(), byTenant: {} };
      for (const [field, v] of Object.entries(hash)) {
        const sep = field.lastIndexOf('|');
        const tenant = field.slice(0, sep);
        const outcome = field.slice(sep + 1) as MetricOutcome;
        if (tenant === '*') point.totals[outcome] = Number(v);
        else (point.byTenant[tenant] ??= {})[outcome] = Number(v);
      }
      return point;
    });
  }

  /** Last `seconds` seconds of this instance's traffic, zero-filled. */
  recent(seconds = 60, now = Date.now()): { second: number; counts: Record<MetricOutcome, number> }[] {
    const end = Math.floor(now / 1000);
    const bySecond = new Map(this.live.map((s) => [s.second, s.counts]));
    return Array.from({ length: seconds }, (_, i) => {
      const second = end - (seconds - 1 - i);
      return { second, counts: bySecond.get(second) ?? zero() };
    });
  }

  prometheus(extra: Record<string, number> = {}): string {
    const lines = [
      '# HELP quotaguard_decisions_total Rate limit decisions by outcome.',
      '# TYPE quotaguard_decisions_total counter',
    ];
    for (const [k, v] of this.counters) {
      const [outcome, degraded] = k.split('|');
      lines.push(`quotaguard_decisions_total{outcome="${outcome}",degraded="${degraded === '1'}"} ${v}`);
    }
    lines.push(
      '# HELP quotaguard_decision_latency_ms Time to reach a decision.',
      '# TYPE quotaguard_decision_latency_ms histogram',
    );
    let cum = 0;
    LATENCY_BUCKETS_MS.forEach((b, i) => {
      cum += this.latency[i]!;
      lines.push(`quotaguard_decision_latency_ms_bucket{le="${b}"} ${cum}`);
    });
    cum += this.latency[LATENCY_BUCKETS_MS.length]!;
    lines.push(`quotaguard_decision_latency_ms_bucket{le="+Inf"} ${cum}`);
    lines.push(`quotaguard_decision_latency_ms_sum ${this.latencySum}`);
    lines.push(`quotaguard_decision_latency_ms_count ${this.latencyCount}`);
    lines.push('# TYPE quotaguard_store_errors_total counter', `quotaguard_store_errors_total ${this.storeErrors}`);
    for (const [name, v] of Object.entries(extra)) lines.push(`# TYPE ${name} gauge`, `${name} ${v}`);
    return lines.join('\n') + '\n';
  }
}
