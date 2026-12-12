export const ALGORITHMS = ['fixed_window', 'sliding_window', 'sliding_log', 'token_bucket', 'gcra'] as const;

export type Algorithm = (typeof ALGORITHMS)[number];

/** One quota, e.g. "100 requests per 60s, bursts of up to 20". */
export interface LimitSpec {
  algorithm: Algorithm;
  /** Requests (or cost units) allowed per window. */
  limit: number;
  /** Window length in milliseconds. For bucket algorithms: time to refill `limit` units. */
  windowMs: number;
  /** Bucket capacity for token_bucket / gcra. Defaults to `limit`. Ignored by window algorithms. */
  burst?: number;
}

/** A limit bound to the storage key it applies to (e.g. tenant + policy + caller identity). */
export interface LimitRequest {
  key: string;
  spec: LimitSpec;
}

export interface LimitResult {
  key: string;
  spec: LimitSpec;
  /** Whether this individual limit had room for the request. */
  allowed: boolean;
  /** Units left after this request (or before it, when the request was rejected). */
  remaining: number;
  /** Milliseconds until the limit is fully replenished / the window resets. */
  resetMs: number;
  /** Milliseconds until a retry of the same cost could succeed; 0 when allowed. */
  retryAfterMs: number;
}

export interface Decision {
  /** True only when every limit had room; consumption is all-or-nothing. */
  allowed: boolean;
  /** Max retryAfter over denying limits (0 when allowed). */
  retryAfterMs: number;
  /** The most restrictive limit — what clients should see in RateLimit headers. */
  binding: LimitResult;
  limits: LimitResult[];
}

export interface ConsumeOptions {
  /** Units to consume (default 1). */
  cost?: number;
  /** Override the clock (ms since epoch). Mainly for tests and simulations. */
  now?: number;
}

/** A store atomically checks a set of limits and consumes from all of them, or none. */
export interface LimiterStore {
  readonly name: string;
  consume(requests: LimitRequest[], options?: ConsumeOptions): Promise<Decision>;
  /** Clears state for the given keys (admin "reset quota" operation). */
  reset(keys: string[]): Promise<void>;
}
