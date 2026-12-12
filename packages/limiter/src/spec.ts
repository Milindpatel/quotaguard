import { ALGORITHMS, type Decision, type LimitRequest, type LimitResult, type LimitSpec } from './types.js';

export class LimitSpecError extends RangeError {
  override name = 'LimitSpecError';
}

const isPosInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;

/** Capacity = the most units a single request could ever consume. */
export function capacityOf(spec: LimitSpec): number {
  return spec.algorithm === 'token_bucket' || spec.algorithm === 'gcra' ? (spec.burst ?? spec.limit) : spec.limit;
}

export function validateSpec(spec: LimitSpec): void {
  if (!ALGORITHMS.includes(spec.algorithm)) throw new LimitSpecError(`unknown algorithm "${String(spec.algorithm)}"`);
  if (!isPosInt(spec.limit)) throw new LimitSpecError('limit must be a positive integer');
  if (!isPosInt(spec.windowMs)) throw new LimitSpecError('windowMs must be a positive integer');
  if (spec.burst !== undefined && !isPosInt(spec.burst)) throw new LimitSpecError('burst must be a positive integer');
  if (spec.algorithm === 'sliding_log' && spec.limit > 100_000) {
    throw new LimitSpecError('sliding_log keeps one entry per unit; limit must be <= 100000');
  }
}

export function validateRequests(requests: LimitRequest[], cost: number): void {
  if (requests.length === 0) throw new LimitSpecError('at least one limit is required');
  if (!isPosInt(cost)) throw new LimitSpecError('cost must be a positive integer');
  const seen = new Set<string>();
  for (const r of requests) {
    validateSpec(r.spec);
    if (!r.key) throw new LimitSpecError('key must be non-empty');
    if (seen.has(r.key)) throw new LimitSpecError(`duplicate key "${r.key}"`);
    seen.add(r.key);
    if (cost > capacityOf(r.spec)) {
      throw new LimitSpecError(`cost ${cost} exceeds capacity ${capacityOf(r.spec)} of limit "${r.key}"`);
    }
  }
}

/** Combines per-limit results into one decision and picks the binding limit. */
export function combine(results: LimitResult[]): Decision {
  const denied = results.filter((r) => !r.allowed);
  const allowed = denied.length === 0;
  let binding: LimitResult;
  if (allowed) {
    // Lowest remaining fraction is the limit the client is closest to hitting.
    binding = results.reduce((a, b) => (b.remaining / capacityOf(b.spec) < a.remaining / capacityOf(a.spec) ? b : a));
  } else {
    binding = denied.reduce((a, b) => (b.retryAfterMs > a.retryAfterMs ? b : a));
  }
  return {
    allowed,
    retryAfterMs: allowed ? 0 : binding.retryAfterMs,
    binding,
    limits: results,
  };
}
