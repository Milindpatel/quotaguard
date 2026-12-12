import type { Decision, LimitResult } from '@quotaguard/limiter';

const sec = (ms: number) => Math.max(0, Math.ceil(ms / 1000));
const quote = (s: string) => `"${s.replace(/[^A-Za-z0-9_-]/g, '_')}"`;

/**
 * Builds response headers for a decision:
 *  - IETF draft-ietf-httpapi-ratelimit-headers: `RateLimit-Policy` lists every
 *    quota that applied; `RateLimit` reports the binding one.
 *  - Widely used legacy `X-RateLimit-*` headers for existing clients.
 *  - `Retry-After` on rejection (seconds, RFC 9110).
 */
export function rateLimitHeaders(decision: Decision, nameOf: (r: LimitResult) => string): Record<string, string> {
  const policies = decision.limits.map((l) => {
    const q =
      l.spec.algorithm === 'token_bucket' || l.spec.algorithm === 'gcra'
        ? (l.spec.burst ?? l.spec.limit)
        : l.spec.limit;
    return `${quote(nameOf(l))};q=${q};w=${sec(l.spec.windowMs)}`;
  });
  const b = decision.binding;
  const headers: Record<string, string> = {
    'ratelimit-policy': policies.join(', '),
    ratelimit: `${quote(nameOf(b))};r=${b.remaining};t=${sec(b.resetMs)}`,
    'x-ratelimit-limit': String(b.spec.limit),
    'x-ratelimit-remaining': String(b.remaining),
    'x-ratelimit-reset': String(sec(b.resetMs)),
  };
  if (!decision.allowed) headers['retry-after'] = String(Math.max(1, sec(decision.retryAfterMs)));
  return headers;
}
