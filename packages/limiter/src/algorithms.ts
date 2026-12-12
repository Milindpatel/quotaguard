/**
 * Pure reference implementations of every algorithm.
 *
 * The Redis Lua script (lua.ts) mirrors these line-for-line, using the same
 * floating point operations in the same order, so the in-memory store and the
 * Redis store return bit-identical decisions for the same input sequence. The
 * parity test suite enforces this.
 *
 * Each `check` is side-effect free: it returns the evaluation plus the state to
 * persist if (and only if) every limit in the request allows it.
 */
import type { LimitSpec } from './types.js';

export interface Evaluation<S> {
  allowed: boolean;
  /** remaining / reset if the request is committed */
  remainingAfter: number;
  resetAfter: number;
  /** remaining / reset if the request is NOT committed (another limit denied) */
  remainingBefore: number;
  resetBefore: number;
  retryAfterMs: number;
  next: S;
  /** Real-time TTL hint for garbage collection of the stored state. */
  ttlMs: number;
}

const GRACE_MS = 1000;

// ---------------------------------------------------------------- fixed window

export interface FixedWindowState {
  idx: number;
  count: number;
}

export function checkFixedWindow(
  state: FixedWindowState | undefined,
  spec: LimitSpec,
  cost: number,
  now: number,
): Evaluation<FixedWindowState> {
  const W = spec.windowMs;
  const L = spec.limit;
  const idx = Math.floor(now / W);
  const count = state && state.idx === idx ? state.count : 0;
  const allowed = count + cost <= L;
  const reset = (idx + 1) * W - now;
  return {
    allowed,
    remainingAfter: allowed ? L - (count + cost) : L - count,
    resetAfter: reset,
    remainingBefore: L - count,
    resetBefore: reset,
    retryAfterMs: allowed ? 0 : reset,
    next: { idx, count: count + cost },
    ttlMs: W + GRACE_MS,
  };
}

// ------------------------------------------------------ sliding window counter

export interface SlidingWindowState {
  idx: number;
  curr: number;
  prev: number;
}

export function checkSlidingWindow(
  state: SlidingWindowState | undefined,
  spec: LimitSpec,
  cost: number,
  now: number,
): Evaluation<SlidingWindowState> {
  const W = spec.windowMs;
  const L = spec.limit;
  const idx = Math.floor(now / W);
  let curr = 0;
  let prev = 0;
  if (state) {
    if (state.idx === idx) {
      curr = state.curr;
      prev = state.prev;
    } else if (state.idx === idx - 1) {
      prev = state.curr;
    }
  }
  const elapsed = now - idx * W;
  const weight = (W - elapsed) / W;
  const est = prev * weight + curr;
  const allowed = est + cost <= L;
  const reset = (idx + 1) * W - now;
  const remainingBefore = Math.max(0, Math.floor(L - est));
  const remainingAfter = allowed ? Math.max(0, Math.floor(L - (prev * weight + (curr + cost)))) : remainingBefore;

  let retry = 0;
  if (!allowed) {
    const room = L - curr - cost;
    if (room >= 0 && prev > 0) {
      // Wait until the previous window's weighted contribution fades enough.
      const target = W * (1 - room / prev);
      retry = Math.max(1, Math.ceil(target - elapsed));
    } else {
      retry = reset;
    }
  }
  return {
    allowed,
    remainingAfter,
    resetAfter: reset,
    remainingBefore,
    resetBefore: reset,
    retryAfterMs: retry,
    next: { idx, curr: curr + cost, prev },
    ttlMs: 2 * W + GRACE_MS,
  };
}

// --------------------------------------------------------- sliding window log

export interface SlidingLogState {
  /** Entry timestamps, ascending. */
  entries: number[];
}

export function checkSlidingLog(
  state: SlidingLogState | undefined,
  spec: LimitSpec,
  cost: number,
  now: number,
): Evaluation<SlidingLogState> {
  const W = spec.windowMs;
  const L = spec.limit;
  // Window is (now - W, now]; entries at or before now - W have expired.
  const live = (state?.entries ?? []).filter((t) => t > now - W);
  const count = live.length;
  const allowed = count + cost <= L;
  const newest = count > 0 ? live[count - 1]! : undefined;
  const resetBefore = newest === undefined ? 0 : newest + W - now;
  let retry = 0;
  if (!allowed) {
    // The (count + cost - L)-th oldest entry must expire first.
    const j = count + cost - L;
    retry = live[j - 1]! + W - now;
  }
  const next = allowed ? [...live, ...Array.from({ length: cost }, () => now)] : live;
  return {
    allowed,
    remainingAfter: allowed ? L - (count + cost) : L - count,
    resetAfter: allowed ? W : resetBefore,
    remainingBefore: L - count,
    resetBefore,
    retryAfterMs: retry,
    next: { entries: next },
    ttlMs: W + GRACE_MS,
  };
}

// --------------------------------------------------------------- token bucket

export interface TokenBucketState {
  tokens: number;
  ts: number;
}

export function checkTokenBucket(
  state: TokenBucketState | undefined,
  spec: LimitSpec,
  cost: number,
  now: number,
): Evaluation<TokenBucketState> {
  const cap = spec.burst ?? spec.limit;
  const rate = spec.limit / spec.windowMs; // tokens per ms
  let tokens = cap;
  if (state) {
    const delta = Math.max(0, now - state.ts);
    tokens = Math.min(cap, state.tokens + delta * rate);
  }
  const allowed = tokens >= cost;
  const after = allowed ? tokens - cost : tokens;
  return {
    allowed,
    remainingAfter: Math.floor(after),
    resetAfter: Math.ceil((cap - after) / rate),
    remainingBefore: Math.floor(tokens),
    resetBefore: Math.ceil((cap - tokens) / rate),
    retryAfterMs: allowed ? 0 : Math.ceil((cost - tokens) / rate),
    next: { tokens: after, ts: now },
    ttlMs: Math.ceil(cap / rate) + GRACE_MS,
  };
}

// ----------------------------------------------- GCRA (generic cell rate alg.)

export interface GcraState {
  /** Theoretical arrival time, ms. */
  tat: number;
}

export function checkGcra(
  state: GcraState | undefined,
  spec: LimitSpec,
  cost: number,
  now: number,
): Evaluation<GcraState> {
  const burst = spec.burst ?? spec.limit;
  const T = spec.windowMs / spec.limit; // emission interval
  const tolerance = burst * T;
  const tat = Math.max(state ? state.tat : now, now);
  const newTat = tat + cost * T;
  const allowAt = newTat - tolerance;
  const allowed = now >= allowAt;
  const remainingBefore = Math.max(0, Math.floor((now - (tat - tolerance)) / T));
  const resetBefore = Math.ceil(tat - now);
  return {
    allowed,
    remainingAfter: allowed ? Math.max(0, Math.floor((now - allowAt) / T)) : remainingBefore,
    resetAfter: allowed ? Math.ceil(newTat - now) : resetBefore,
    remainingBefore,
    resetBefore,
    retryAfterMs: allowed ? 0 : Math.ceil(allowAt - now),
    next: { tat: newTat },
    ttlMs: Math.ceil(newTat - now) + GRACE_MS,
  };
}
