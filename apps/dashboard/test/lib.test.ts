import { describe, expect, it } from 'vitest';
import {
  denialRate,
  describeLimit,
  formatWindow,
  parseLimit,
  sparkline,
  sum,
  tenantTable,
  type Counts,
} from '../src/lib';

const c = (over: Partial<Counts>): Counts => ({
  allowed: 0,
  denied: 0,
  unavailable: 0,
  shadow_denied: 0,
  unmatched: 0,
  ...over,
});

describe('dashboard helpers', () => {
  it('formats windows', () => {
    expect(formatWindow(1000)).toBe('1s');
    expect(formatWindow(60_000)).toBe('1m');
    expect(formatWindow(7_200_000)).toBe('2h');
    expect(formatWindow(250)).toBe('250ms');
  });

  it('parses limit shorthand', () => {
    expect(parseLimit('100/1m', 'sliding_window')).toEqual({
      algorithm: 'sliding_window',
      limit: 100,
      windowMs: 60_000,
    });
    expect(parseLimit('20/s burst 40', 'token_bucket')).toEqual({
      algorithm: 'token_bucket',
      limit: 20,
      windowMs: 1000,
      burst: 40,
    });
    expect(parseLimit('5000 / 1h', 'fixed_window')?.windowMs).toBe(3_600_000);
    expect(parseLimit('lots', 'gcra')).toBeNull();
    expect(parseLimit('0/1s', 'gcra')).toBeNull();
  });

  it('describes limits', () => {
    expect(describeLimit({ algorithm: 'token_bucket', limit: 20, windowMs: 1000, burst: 40 })).toBe(
      '20 / 1s, burst 40 · token bucket',
    );
  });

  it('computes denial rate only over enforced traffic', () => {
    expect(denialRate(c({ allowed: 3, denied: 1, shadow_denied: 50 }))).toBe(25);
    expect(denialRate(c({ unmatched: 9 }))).toBeNull();
  });

  it('sums points and builds sparklines', () => {
    expect(sum([{ counts: c({ allowed: 1 }) }, { counts: c({ allowed: 2, denied: 1 }) }])).toMatchObject({
      allowed: 3,
      denied: 1,
    });
    expect(sparkline([0, 5, 10], 100, 10)).toBe('0.0,10.0 50.0,5.0 100.0,0.0');
    expect(sparkline([], 100, 10)).toBe('');
  });

  it('aggregates tenants across minutes, busiest first', () => {
    const rows = tenantTable([
      { minute: 0, totals: c({}), byTenant: { a: { allowed: 1 }, b: { allowed: 5, denied: 2 } } },
      { minute: 60_000, totals: c({}), byTenant: { a: { allowed: 1, denied: 1 } } },
    ]);
    expect(rows).toEqual([
      { tenant: 'b', counts: { allowed: 5, denied: 2 } },
      { tenant: 'a', counts: { allowed: 2, denied: 1 } },
    ]);
  });
});
