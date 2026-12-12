/**
 * Atomic multi-limit consume, executed inside Redis.
 *
 * KEYS: two per limit -> [state key, aux key (sliding_log sequence)]
 * ARGV: now (ms, or -1 to use Redis server TIME), cost, n,
 *       then per limit: algorithm, limit, windowMs, burst (0 = default)
 *
 * Phase 1 evaluates every limit without writing; phase 2 commits all of them
 * only when every limit allowed the request. This is what makes
 * "10/s AND 1000/h" quotas all-or-nothing: a request rejected by the hourly
 * limit does not burn a token in the per-second bucket.
 *
 * Every formula mirrors algorithms.ts exactly (same operations, same order) so
 * results are bit-identical to the in-memory store.
 *
 * Returns: [now, committed, then per limit: allowed, remaining, resetMs, retryAfterMs]
 */
export const CONSUME_LUA = `
local function fmt(x) return string.format('%.17g', x) end
local GRACE = 1000

local now = tonumber(ARGV[1])
if now < 0 then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local cost = tonumber(ARGV[2])
local n = tonumber(ARGV[3])

local function fixed_window(key, L, W)
  local idx = math.floor(now / W)
  local s = redis.call('HMGET', key, 'idx', 'count')
  local count = 0
  if s[1] and tonumber(s[1]) == idx then count = tonumber(s[2]) end
  local allowed = count + cost <= L
  local reset = (idx + 1) * W - now
  local e = { allowed = allowed, rb = L - count, sb = reset, sa = reset, retry = 0 }
  if allowed then e.ra = L - (count + cost) else e.ra = L - count; e.retry = reset end
  e.commit = function()
    redis.call('HSET', key, 'idx', fmt(idx), 'count', fmt(count + cost))
    redis.call('PEXPIRE', key, W + GRACE)
  end
  return e
end

local function sliding_window(key, L, W)
  local idx = math.floor(now / W)
  local s = redis.call('HMGET', key, 'idx', 'curr', 'prev')
  local curr, prev = 0, 0
  if s[1] then
    local sidx = tonumber(s[1])
    if sidx == idx then
      curr = tonumber(s[2]); prev = tonumber(s[3])
    elseif sidx == idx - 1 then
      prev = tonumber(s[2])
    end
  end
  local elapsed = now - idx * W
  local weight = (W - elapsed) / W
  local est = prev * weight + curr
  local allowed = est + cost <= L
  local reset = (idx + 1) * W - now
  local rb = math.max(0, math.floor(L - est))
  local ra = rb
  if allowed then ra = math.max(0, math.floor(L - (prev * weight + (curr + cost)))) end
  local retry = 0
  if not allowed then
    local room = L - curr - cost
    if room >= 0 and prev > 0 then
      local target = W * (1 - room / prev)
      retry = math.max(1, math.ceil(target - elapsed))
    else
      retry = reset
    end
  end
  local e = { allowed = allowed, ra = ra, rb = rb, sa = reset, sb = reset, retry = retry }
  e.commit = function()
    redis.call('HSET', key, 'idx', fmt(idx), 'curr', fmt(curr + cost), 'prev', fmt(prev))
    redis.call('PEXPIRE', key, 2 * W + GRACE)
  end
  return e
end

local function sliding_log(key, aux, L, W)
  redis.call('ZREMRANGEBYSCORE', key, '-inf', fmt(now - W))
  local count = redis.call('ZCARD', key)
  local allowed = count + cost <= L
  local sb = 0
  if count > 0 then
    local newest = redis.call('ZRANGE', key, -1, -1, 'WITHSCORES')
    sb = tonumber(newest[2]) + W - now
  end
  local retry = 0
  if not allowed then
    local j = count + cost - L
    local entry = redis.call('ZRANGE', key, j - 1, j - 1, 'WITHSCORES')
    retry = tonumber(entry[2]) + W - now
  end
  local e = { allowed = allowed, rb = L - count, sb = sb, retry = retry }
  if allowed then e.ra = L - (count + cost); e.sa = W else e.ra = L - count; e.sa = sb end
  e.commit = function()
    for _ = 1, cost do
      local seq = redis.call('INCR', aux)
      redis.call('ZADD', key, fmt(now), fmt(now) .. ':' .. seq)
    end
    redis.call('PEXPIRE', key, W + GRACE)
    redis.call('PEXPIRE', aux, W + GRACE)
  end
  return e
end

local function token_bucket(key, L, W, B)
  local cap = B
  local rate = L / W
  local tokens = cap
  local s = redis.call('HMGET', key, 'tokens', 'ts')
  if s[1] then
    local delta = math.max(0, now - tonumber(s[2]))
    tokens = math.min(cap, tonumber(s[1]) + delta * rate)
  end
  local allowed = tokens >= cost
  local after = tokens
  if allowed then after = tokens - cost end
  local retry = 0
  if not allowed then retry = math.ceil((cost - tokens) / rate) end
  local e = {
    allowed = allowed,
    ra = math.floor(after), sa = math.ceil((cap - after) / rate),
    rb = math.floor(tokens), sb = math.ceil((cap - tokens) / rate),
    retry = retry,
  }
  e.commit = function()
    redis.call('HSET', key, 'tokens', fmt(after), 'ts', fmt(now))
    redis.call('PEXPIRE', key, math.ceil(cap / rate) + GRACE)
  end
  return e
end

local function gcra(key, L, W, B)
  local T = W / L
  local tolerance = B * T
  local stored = redis.call('GET', key)
  local tat = now
  if stored then tat = tonumber(stored) end
  tat = math.max(tat, now)
  local newTat = tat + cost * T
  local allowAt = newTat - tolerance
  local allowed = now >= allowAt
  local rb = math.max(0, math.floor((now - (tat - tolerance)) / T))
  local sb = math.ceil(tat - now)
  local e = { allowed = allowed, rb = rb, sb = sb, ra = rb, sa = sb, retry = 0 }
  if allowed then
    e.ra = math.max(0, math.floor((now - allowAt) / T))
    e.sa = math.ceil(newTat - now)
  else
    e.retry = math.ceil(allowAt - now)
  end
  e.commit = function()
    redis.call('SET', key, fmt(newTat), 'PX', math.ceil(newTat - now) + GRACE)
  end
  return e
end

local evals = {}
local all_ok = true
for i = 1, n do
  local b = 3 + (i - 1) * 4
  local algo = ARGV[b + 1]
  local L = tonumber(ARGV[b + 2])
  local W = tonumber(ARGV[b + 3])
  local B = tonumber(ARGV[b + 4])
  if B == 0 then B = L end
  local key = KEYS[(i - 1) * 2 + 1]
  local aux = KEYS[(i - 1) * 2 + 2]
  local e
  if algo == 'fixed_window' then e = fixed_window(key, L, W)
  elseif algo == 'sliding_window' then e = sliding_window(key, L, W)
  elseif algo == 'sliding_log' then e = sliding_log(key, aux, L, W)
  elseif algo == 'token_bucket' then e = token_bucket(key, L, W, B)
  elseif algo == 'gcra' then e = gcra(key, L, W, B)
  else return redis.error_reply('unknown algorithm ' .. tostring(algo)) end
  evals[i] = e
  if not e.allowed then all_ok = false end
end

if all_ok then
  for i = 1, n do evals[i].commit() end
end

local out = { now, all_ok and 1 or 0 }
for i = 1, n do
  local e = evals[i]
  out[#out + 1] = e.allowed and 1 or 0
  if all_ok then
    out[#out + 1] = e.ra; out[#out + 1] = e.sa
  else
    out[#out + 1] = e.rb; out[#out + 1] = e.sb
  end
  out[#out + 1] = e.retry
end
return out
`;
