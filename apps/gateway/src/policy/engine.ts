import { MemoryStore, type Decision, type LimiterStore, type LimitRequest } from '@quotaguard/limiter';
import type { FailMode, Tenant } from '../domain/types.js';
import { rateLimitHeaders } from '../http/headers.js';
import type { CompiledPolicy, PolicyCache } from './cache.js';

export interface RequestContext {
  method: string;
  path: string;
  ip: string;
  headers: Record<string, string | string[] | undefined>;
  tenant: Tenant | null;
  keyId: string | null;
}

export type Outcome = 'allowed' | 'denied' | 'unavailable';

export interface GatewayDecision {
  outcome: Outcome;
  /** True when the primary store failed and a fail mode decided instead. */
  degraded: boolean;
  matched: CompiledPolicy[];
  decision: Decision | null;
  /** Names of shadow policies that would have rejected this request. */
  shadowDenied: string[];
  headers: Record<string, string>;
  latencyMs: number;
}

const FAIL_RANK: Record<FailMode, number> = { open: 0, local: 1, closed: 2 };

export function identityValue(identity: string, ctx: RequestContext): string {
  switch (identity) {
    case 'api_key':
      return ctx.keyId ? `key:${ctx.keyId}` : `ip:${ctx.ip}`;
    case 'tenant':
      return ctx.tenant ? `tenant:${ctx.tenant.id}` : `ip:${ctx.ip}`;
    case 'ip':
      return `ip:${ctx.ip}`;
    default: {
      const name = identity.slice('header:'.length).toLowerCase();
      const raw = ctx.headers[name];
      const v = (Array.isArray(raw) ? raw[0] : raw)?.slice(0, 128);
      return v ? `hdr:${v}` : 'hdr:<none>';
    }
  }
}

/** Storage key of limit `index` of a policy for one caller. */
export const limitKey = (policyId: string, index: number, identity: string) => `${policyId}:${index}:${identity}`;

export function buildRequests(policies: CompiledPolicy[], ctx: RequestContext) {
  const requests: LimitRequest[] = [];
  const owner = new Map<string, CompiledPolicy>();
  for (const p of policies) {
    const who = identityValue(p.identity, ctx);
    p.limits.forEach((spec, i) => {
      const key = limitKey(p.id, i, who);
      requests.push({ key, spec });
      owner.set(key, p);
    });
  }
  return { requests, owner };
}

export interface EngineHooks {
  onStoreError?: (err: unknown) => void;
}

/**
 * Turns a request into a decision:
 *  1. find matching enforce + shadow policies (in-memory, no I/O)
 *  2. one atomic consume across every enforce limit (single Redis round trip)
 *  3. shadow policies evaluated in parallel on their own keys; they never block
 *  4. on store failure the strictest fail mode among matched policies applies
 */
export class DecisionEngine {
  /** Per-instance fallback for failMode=local. */
  readonly local = new MemoryStore({ maxKeys: 50_000 });

  constructor(
    private readonly cache: PolicyCache,
    private readonly store: LimiterStore,
    private readonly hooks: EngineHooks = {},
  ) {}

  async decide(ctx: RequestContext): Promise<GatewayDecision> {
    const started = performance.now();
    const matched = this.cache.match(ctx.tenant?.id ?? null, ctx.method, ctx.path);
    const enforce = matched.filter((p) => p.mode === 'enforce');
    const shadow = matched.filter((p) => p.mode === 'shadow');

    const shadowTask = this.evaluateShadow(shadow, ctx);
    const result: GatewayDecision = {
      outcome: 'allowed',
      degraded: false,
      matched,
      decision: null,
      shadowDenied: [],
      headers: {},
      latencyMs: 0,
    };

    if (enforce.length > 0) {
      const { requests, owner } = buildRequests(enforce, ctx);
      let decision: Decision | null = null;
      try {
        decision = await this.store.consume(requests);
      } catch (err) {
        this.hooks.onStoreError?.(err);
        result.degraded = true;
        const failMode = enforce.reduce<FailMode>(
          (m, p) => (FAIL_RANK[p.failMode] > FAIL_RANK[m] ? p.failMode : m),
          'open',
        );
        if (failMode === 'closed') {
          result.outcome = 'unavailable';
        } else if (failMode === 'local') {
          decision = await this.local.consume(requests);
        }
        result.headers['x-quotaguard-degraded'] = failMode;
      }
      if (decision) {
        result.decision = decision;
        result.outcome = decision.allowed ? 'allowed' : 'denied';
        Object.assign(
          result.headers,
          rateLimitHeaders(decision, (l) => owner.get(l.key)?.name ?? 'quota'),
        );
      }
    }

    result.shadowDenied = await shadowTask;
    result.latencyMs = performance.now() - started;
    return result;
  }

  private async evaluateShadow(policies: CompiledPolicy[], ctx: RequestContext): Promise<string[]> {
    if (policies.length === 0) return [];
    // Each shadow policy is evaluated independently so one doesn't mask another.
    const results = await Promise.all(
      policies.map(async (p) => {
        try {
          const { requests } = buildRequests([p], ctx);
          const d = await this.store.consume(requests);
          return d.allowed ? null : p.name;
        } catch {
          return null;
        }
      }),
    );
    return results.filter((n): n is string => n !== null);
  }
}
