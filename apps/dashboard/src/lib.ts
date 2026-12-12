/** Pure helpers (unit tested). */

export type Outcome = 'allowed' | 'denied' | 'unavailable' | 'shadow_denied' | 'unmatched';
export type Counts = Record<Outcome, number>;

export interface SecondPoint {
  second: number;
  counts: Counts;
}

export interface MinutePoint {
  minute: number;
  totals: Counts;
  byTenant: Record<string, Partial<Counts>>;
}

export interface LimitSpec {
  algorithm: 'fixed_window' | 'sliding_window' | 'sliding_log' | 'token_bucket' | 'gcra';
  limit: number;
  windowMs: number;
  burst?: number;
}

export function formatWindow(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

export function describeLimit(l: LimitSpec): string {
  const base = `${l.limit.toLocaleString('en-US')} / ${formatWindow(l.windowMs)}`;
  const burst = l.burst !== undefined && l.burst !== l.limit ? `, burst ${l.burst}` : '';
  return `${base}${burst} · ${l.algorithm.replace('_', ' ')}`;
}

/** Parses "100/1m", "20/s burst 40", "5000/1h" style shorthand used in the policy form. */
export function parseLimit(text: string, algorithm: LimitSpec['algorithm']): LimitSpec | null {
  const m = /^\s*(\d+)\s*\/\s*(\d*)\s*(ms|s|m|h)\s*(?:burst\s*(\d+))?\s*$/i.exec(text);
  if (!m) return null;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[3]!.toLowerCase() as 'ms' | 's' | 'm' | 'h'];
  const spec: LimitSpec = { algorithm, limit: Number(m[1]), windowMs: Number(m[2] || 1) * unit };
  if (m[4]) spec.burst = Number(m[4]);
  if (spec.limit <= 0 || spec.windowMs <= 0) return null;
  return spec;
}

/** Denial rate in percent, or null when there was no enforced traffic. */
export function denialRate(c: Partial<Counts>): number | null {
  const total = (c.allowed ?? 0) + (c.denied ?? 0);
  return total === 0 ? null : (100 * (c.denied ?? 0)) / total;
}

export function sum(points: { counts: Counts }[] | { totals: Counts }[]): Counts {
  const out: Counts = { allowed: 0, denied: 0, unavailable: 0, shadow_denied: 0, unmatched: 0 };
  for (const p of points) {
    const c = 'counts' in p ? p.counts : p.totals;
    for (const k of Object.keys(out) as Outcome[]) out[k] += c[k] ?? 0;
  }
  return out;
}

/** Builds an SVG polyline "points" attribute for a series scaled into w×h. */
export function sparkline(values: number[], w: number, h: number, max = Math.max(1, ...values)): string {
  if (values.length === 0) return '';
  const step = values.length > 1 ? w / (values.length - 1) : 0;
  return values.map((v, i) => `${(i * step).toFixed(1)},${(h - (v / max) * h).toFixed(1)}`).join(' ');
}

export function tenantTable(series: MinutePoint[]): { tenant: string; counts: Partial<Counts> }[] {
  const acc = new Map<string, Partial<Counts>>();
  for (const p of series) {
    for (const [tenant, c] of Object.entries(p.byTenant)) {
      const cur = acc.get(tenant) ?? {};
      for (const [k, v] of Object.entries(c) as [Outcome, number][]) cur[k] = (cur[k] ?? 0) + v;
      acc.set(tenant, cur);
    }
  }
  return [...acc.entries()]
    .map(([tenant, counts]) => ({ tenant, counts }))
    .sort(
      (a, b) => (b.counts.allowed ?? 0) + (b.counts.denied ?? 0) - ((a.counts.allowed ?? 0) + (a.counts.denied ?? 0)),
    );
}
