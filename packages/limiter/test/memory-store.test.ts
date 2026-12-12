import { describe, expect, it } from 'vitest';
import { LimitSpecError, MemoryStore, type LimitRequest, type LimitSpec } from '../src/index.js';

const T0 = 1_700_000_000_000; // aligned to 1s/60s windows
const req = (spec: LimitSpec, key = 'k'): LimitRequest[] => [{ key, spec }];

async function run(store: MemoryStore, reqs: LimitRequest[], now: number, n: number, cost = 1) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await store.consume(reqs, { now, cost }));
  return out;
}

describe('fixed_window', () => {
  const spec: LimitSpec = { algorithm: 'fixed_window', limit: 3, windowMs: 1000 };

  it('allows up to the limit then denies until the window resets', async () => {
    const s = new MemoryStore();
    const d = await run(s, req(spec), T0 + 100, 4);
    expect(d.map((x) => x.allowed)).toEqual([true, true, true, false]);
    expect(d[2]!.binding.remaining).toBe(0);
    expect(d[3]!.retryAfterMs).toBe(900);
    expect((await s.consume(req(spec), { now: T0 + 1000 })).allowed).toBe(true);
  });

  it('allows a boundary burst of 2x limit (documented weakness)', async () => {
    const s = new MemoryStore();
    const a = await run(s, req(spec), T0 + 999, 3);
    const b = await run(s, req(spec), T0 + 1000, 3);
    expect([...a, ...b].every((x) => x.allowed)).toBe(true);
  });
});

describe('sliding_window', () => {
  const spec: LimitSpec = { algorithm: 'sliding_window', limit: 10, windowMs: 1000 };

  it('weights the previous window and smooths the boundary burst', async () => {
    const s = new MemoryStore();
    await run(s, req(spec), T0 + 900, 10);
    // 100ms into the next window, previous window still weighs 0.9 * 10 = 9.
    const d = await run(s, req(spec), T0 + 1100, 2);
    expect(d.map((x) => x.allowed)).toEqual([true, false]);
    expect(d[1]!.retryAfterMs).toBeGreaterThan(0);
    // Retry hint is honest: after waiting it, the request succeeds.
    const ok = await s.consume(req(spec), { now: T0 + 1100 + d[1]!.retryAfterMs });
    expect(ok.allowed).toBe(true);
  });

  it('forgets windows older than one period', async () => {
    const s = new MemoryStore();
    await run(s, req(spec), T0, 10);
    expect((await s.consume(req(spec), { now: T0 + 2500 })).binding.remaining).toBe(9);
  });
});

describe('sliding_log', () => {
  const spec: LimitSpec = { algorithm: 'sliding_log', limit: 3, windowMs: 1000 };

  it('is exact: an entry frees capacity exactly windowMs after it was recorded', async () => {
    const s = new MemoryStore();
    await s.consume(req(spec), { now: T0 });
    await s.consume(req(spec), { now: T0 + 200 });
    await s.consume(req(spec), { now: T0 + 400 });
    const denied = await s.consume(req(spec), { now: T0 + 999 });
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(1);
    expect((await s.consume(req(spec), { now: T0 + 1000 })).allowed).toBe(true);
    expect((await s.consume(req(spec), { now: T0 + 1000 })).allowed).toBe(false);
  });

  it('computes retry for weighted cost from the right entry', async () => {
    const s = new MemoryStore();
    await run(s, req(spec), T0, 1);
    await run(s, req(spec), T0 + 100, 1);
    await run(s, req(spec), T0 + 200, 1);
    const d = await s.consume(req(spec), { now: T0 + 300, cost: 2 });
    expect(d.retryAfterMs).toBe(T0 + 100 + 1000 - (T0 + 300));
  });
});

describe('token_bucket', () => {
  const spec: LimitSpec = { algorithm: 'token_bucket', limit: 10, windowMs: 1000, burst: 5 };

  it('allows a burst up to capacity and refills at limit/window', async () => {
    const s = new MemoryStore();
    const d = await run(s, req(spec), T0, 6);
    expect(d.filter((x) => x.allowed)).toHaveLength(5);
    expect(d[5]!.retryAfterMs).toBe(100); // 10 tokens/s
    expect((await s.consume(req(spec), { now: T0 + 100 })).allowed).toBe(true);
    expect((await s.consume(req(spec), { now: T0 + 100 })).allowed).toBe(false);
  });

  it('never exceeds capacity after a long idle period', async () => {
    const s = new MemoryStore();
    await s.consume(req(spec), { now: T0 });
    const d = await s.consume(req(spec), { now: T0 + 3_600_000 });
    expect(d.binding.remaining).toBe(4);
    expect(d.binding.resetMs).toBe(100);
  });
});

describe('gcra', () => {
  const spec: LimitSpec = { algorithm: 'gcra', limit: 10, windowMs: 1000, burst: 3 };

  it('admits burst then spaces requests by the emission interval', async () => {
    const s = new MemoryStore();
    const d = await run(s, req(spec), T0, 4);
    expect(d.map((x) => x.allowed)).toEqual([true, true, true, false]);
    expect(d.map((x) => x.binding.remaining)).toEqual([2, 1, 0, 0]);
    expect(d[3]!.retryAfterMs).toBe(100);
    expect((await s.consume(req(spec), { now: T0 + 100 })).allowed).toBe(true);
  });

  it('denied requests do not push the theoretical arrival time', async () => {
    const s = new MemoryStore();
    await run(s, req(spec), T0, 3);
    await run(s, req(spec), T0 + 50, 20); // all denied
    expect((await s.consume(req(spec), { now: T0 + 100 })).allowed).toBe(true);
  });
});

describe('multi-limit atomicity', () => {
  const perSecond: LimitSpec = { algorithm: 'token_bucket', limit: 5, windowMs: 1000 };
  const perMinute: LimitSpec = { algorithm: 'fixed_window', limit: 7, windowMs: 60_000 };
  const both: LimitRequest[] = [
    { key: 'sec', spec: perSecond },
    { key: 'min', spec: perMinute },
  ];

  it('consumes from all limits or none', async () => {
    const s = new MemoryStore();
    const first = await run(s, both, T0, 6);
    expect(first.filter((d) => d.allowed)).toHaveLength(5);
    const denied = first[5]!;
    expect(denied.binding.key).toBe('sec');
    // The per-minute limit was NOT charged for the rejected request.
    expect(denied.limits.find((l) => l.key === 'min')!.remaining).toBe(2);

    const later = await run(s, both, T0 + 1000, 3);
    expect(later.map((d) => d.allowed)).toEqual([true, true, false]);
    expect(later[2]!.binding.key).toBe('min');
    // ...and the per-second bucket kept its tokens when the minute limit said no.
    expect(later[2]!.limits.find((l) => l.key === 'sec')!.remaining).toBe(3);
  });

  it('binding limit is the one closest to exhaustion', async () => {
    const s = new MemoryStore();
    const d = await s.consume(both, { now: T0 });
    // sec: 4/5 = 0.80 left, min: 6/7 = 0.86 left -> the per-second bucket binds.
    expect(d.binding.key).toBe('sec');
  });
});

describe('validation and housekeeping', () => {
  const spec: LimitSpec = { algorithm: 'fixed_window', limit: 3, windowMs: 1000 };

  it('rejects invalid specs and costs', async () => {
    const s = new MemoryStore();
    await expect(s.consume(req({ ...spec, limit: 0 }))).rejects.toBeInstanceOf(LimitSpecError);
    await expect(s.consume(req(spec), { cost: 4 })).rejects.toThrow(/exceeds capacity/);
    await expect(s.consume(req(spec), { cost: 1.5 })).rejects.toThrow(/cost/);
    await expect(s.consume([])).rejects.toThrow(/at least one/);
    await expect(
      s.consume([
        { key: 'a', spec },
        { key: 'a', spec },
      ]),
    ).rejects.toThrow(/duplicate/);
  });

  it('reset() clears a key', async () => {
    const s = new MemoryStore();
    await run(s, req(spec), T0, 3);
    await s.reset(['k']);
    expect((await s.consume(req(spec), { now: T0 })).binding.remaining).toBe(2);
  });

  it('evicts beyond maxKeys', async () => {
    const s = new MemoryStore({ maxKeys: 10 });
    for (let i = 0; i < 25; i++) await s.consume(req(spec, `k${i}`), { now: T0 });
    expect(s.size).toBeLessThanOrEqual(10);
  });

  it('discards state when a key switches algorithm', async () => {
    const s = new MemoryStore();
    await run(s, req(spec), T0, 3);
    const d = await s.consume(req({ algorithm: 'gcra', limit: 3, windowMs: 1000 }), { now: T0 });
    expect(d.allowed).toBe(true);
  });
});
