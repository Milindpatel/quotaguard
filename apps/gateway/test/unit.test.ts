import { MemoryStore, type LimiterStore } from '@quotaguard/limiter';
import { describe, expect, it } from 'vitest';
import { PolicyInputSchema } from '../src/domain/schemas.js';
import type { Policy } from '../src/domain/types.js';
import { rateLimitHeaders } from '../src/http/headers.js';
import type { CompiledPolicy, PolicyCache } from '../src/policy/cache.js';
import { DecisionEngine, identityValue, type RequestContext } from '../src/policy/engine.js';
import { compilePattern, matchesPath } from '../src/policy/matcher.js';

describe('path patterns', () => {
  const cases: [string, string, boolean][] = [
    ['/v1/users', '/v1/users', true],
    ['/v1/users', '/v1/users/', true],
    ['/v1/users', '/v1/users/1', false],
    ['/v1/users/*', '/v1/users/42', true],
    ['/v1/users/*', '/v1/users/42/orders', false],
    ['/v1/:id/orders', '/v1/abc/orders', true],
    ['/api/**', '/api', true],
    ['/api/**', '/api/a/b/c', true],
    ['/api/**', '/apix', false],
    ['/**', '/anything/at/all', true],
    ['/', '/', true],
    ['/', '/x', false],
    ['/v1.0/x', '/v1x0/x', false],
  ];
  it.each(cases)('%s vs %s -> %s', (pattern, path, expected) => {
    expect(matchesPath(compilePattern(pattern), path)).toBe(expected);
  });

  it('rejects malformed patterns', () => {
    expect(() => compilePattern('api')).toThrow(/start with/);
    expect(() => compilePattern('/a/**/b')).toThrow(/last segment/);
    expect(() => compilePattern('/a/(.*)')).toThrow(/invalid path segment/);
  });

  it('ranks literal segments as more specific than wildcards', () => {
    expect(compilePattern('/v1/users').specificity).toBeGreaterThan(compilePattern('/v1/*').specificity);
  });
});

describe('policy validation', () => {
  const base = {
    name: 'api',
    pathPattern: '/api/**',
    limits: [{ algorithm: 'token_bucket', limit: 10, windowMs: 1000, burst: 20 }],
  };

  it('applies defaults', () => {
    const p = PolicyInputSchema.parse(base);
    expect(p).toMatchObject({ tenantId: null, identity: 'api_key', mode: 'enforce', failMode: 'open', methods: [] });
  });

  it.each([
    [{ name: 'Bad Name' }, 'name'],
    [{ pathPattern: '/a/**/b' }, 'pathPattern'],
    [{ identity: 'cookie' }, 'identity'],
    [{ limits: [] }, 'limits'],
    [{ limits: [{ algorithm: 'fixed_window', limit: 5, windowMs: 1000, burst: 9 }] }, 'limits.0.burst'],
    [{ limits: [{ algorithm: 'sliding_log', limit: 50_000, windowMs: 1000 }] }, 'limits.0.limit'],
    [{ limits: [{ algorithm: 'leaky', limit: 5, windowMs: 1000 }] }, 'limits.0.algorithm'],
    [{ methods: ['FETCH'] }, 'methods.0'],
  ])('rejects %j', (override, path) => {
    const r = PolicyInputSchema.safeParse({ ...base, ...override });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.path.join('.'))).toContain(path);
  });

  it('accepts header identities', () => {
    expect(PolicyInputSchema.parse({ ...base, identity: 'header:X-User-Id' }).identity).toBe('header:X-User-Id');
  });
});

const ctx = (over: Partial<RequestContext> = {}): RequestContext => ({
  method: 'GET',
  path: '/api/items',
  ip: '10.0.0.1',
  headers: {},
  tenant: { id: 't1', name: 'acme', plan: 'pro', createdAt: '' },
  keyId: 'k1',
  ...over,
});

describe('identity resolution', () => {
  it('derives the caller identity per policy type', () => {
    expect(identityValue('api_key', ctx())).toBe('key:k1');
    expect(identityValue('tenant', ctx())).toBe('tenant:t1');
    expect(identityValue('ip', ctx())).toBe('ip:10.0.0.1');
    expect(identityValue('header:X-User', ctx({ headers: { 'x-user': 'u9' } }))).toBe('hdr:u9');
    expect(identityValue('header:X-User', ctx())).toBe('hdr:<none>');
  });

  it('falls back to IP for anonymous callers', () => {
    expect(identityValue('api_key', ctx({ keyId: null, tenant: null }))).toBe('ip:10.0.0.1');
  });
});

describe('rate limit headers', () => {
  it('emits IETF draft + legacy headers and Retry-After on denial', async () => {
    const store = new MemoryStore();
    const reqs = [
      { key: 'a', spec: { algorithm: 'fixed_window' as const, limit: 1, windowMs: 60_000 } },
      { key: 'b', spec: { algorithm: 'token_bucket' as const, limit: 10, windowMs: 1000, burst: 20 } },
    ];
    await store.consume(reqs, { now: 0 });
    const d = await store.consume(reqs, { now: 1500 });
    const h = rateLimitHeaders(d, (l) => (l.key === 'a' ? 'hourly cap' : 'burst'));
    expect(h['ratelimit-policy']).toBe('"hourly_cap";q=1;w=60, "burst";q=20;w=1');
    expect(h.ratelimit).toBe('"hourly_cap";r=0;t=59');
    expect(h['retry-after']).toBe('59');
    expect(h['x-ratelimit-remaining']).toBe('0');
  });
});

function policy(over: Partial<Policy>): CompiledPolicy {
  const p: Policy = {
    id: over.name ?? 'p',
    tenantId: null,
    name: 'p',
    description: '',
    methods: [],
    pathPattern: '/**',
    identity: 'api_key',
    limits: [{ algorithm: 'fixed_window', limit: 2, windowMs: 60_000 }],
    mode: 'enforce',
    failMode: 'open',
    priority: 100,
    enabled: true,
    version: 1,
    createdAt: '',
    updatedAt: '',
    ...over,
  };
  return { ...p, compiled: compilePattern(p.pathPattern) };
}

const fakeCache = (policies: CompiledPolicy[]) => ({ match: () => policies }) as unknown as PolicyCache;
const brokenStore: LimiterStore = {
  name: 'broken',
  consume: () => Promise.reject(new Error('ECONNREFUSED')),
  reset: () => Promise.resolve(),
};

describe('DecisionEngine', () => {
  it('allows when nothing matches and sets no headers', async () => {
    const d = await new DecisionEngine(fakeCache([]), new MemoryStore()).decide(ctx());
    expect(d).toMatchObject({ outcome: 'allowed', degraded: false, headers: {} });
  });

  it('enforces and reports the binding policy name', async () => {
    const engine = new DecisionEngine(fakeCache([policy({ name: 'tiny' })]), new MemoryStore());
    await engine.decide(ctx());
    await engine.decide(ctx());
    const d = await engine.decide(ctx());
    expect(d.outcome).toBe('denied');
    expect(d.headers.ratelimit).toMatch(/^"tiny";r=0/);
  });

  it('shadow policies record would-be denials but never block', async () => {
    const engine = new DecisionEngine(fakeCache([policy({ name: 'trial', mode: 'shadow' })]), new MemoryStore());
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await engine.decide(ctx()));
    expect(results.map((r) => r.outcome)).toEqual(['allowed', 'allowed', 'allowed']);
    expect(results[2]!.shadowDenied).toEqual(['trial']);
    expect(results[2]!.headers).toEqual({});
  });

  it('fail-open allows and flags degraded', async () => {
    const errors: unknown[] = [];
    const engine = new DecisionEngine(fakeCache([policy({})]), brokenStore, { onStoreError: (e) => errors.push(e) });
    const d = await engine.decide(ctx());
    expect(d).toMatchObject({ outcome: 'allowed', degraded: true });
    expect(d.headers['x-quotaguard-degraded']).toBe('open');
    expect(errors).toHaveLength(1);
  });

  it('the strictest fail mode among matched policies wins', async () => {
    const engine = new DecisionEngine(
      fakeCache([policy({ name: 'a', failMode: 'open' }), policy({ name: 'b', failMode: 'closed' })]),
      brokenStore,
    );
    expect((await engine.decide(ctx())).outcome).toBe('unavailable');
  });

  it('fail-local keeps enforcing with the per-instance memory store', async () => {
    const engine = new DecisionEngine(fakeCache([policy({ failMode: 'local' })]), brokenStore);
    const outcomes = [];
    for (let i = 0; i < 3; i++) outcomes.push((await engine.decide(ctx())).outcome);
    expect(outcomes).toEqual(['allowed', 'allowed', 'denied']);
  });
});
