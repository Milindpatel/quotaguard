# quotaguard

[![CI](https://github.com/Milindpatel/quotaguard/actions/workflows/ci.yml/badge.svg)](https://github.com/Milindpatel/quotaguard/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178c6)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

**quotaguard** is a self-hosted, distributed rate-limiting gateway. Put it in front of any HTTP API and it enforces per-tenant, per-key, per-IP or per-header quotas across any number of gateway replicas, with **one Redis round trip per request**. Five algorithms (token bucket, GCRA, sliding window, sliding log, fixed window) run as a single atomic Lua script that evaluates _all_ of a request's limits and consumes from all of them or none. Policies live in Postgres, hot-reload across replicas over Redis pub/sub, can run in **shadow mode** to trial a new limit on real traffic, and each one declares what to do when Redis is down: fail open, fail closed, or fall back to a local limiter. A React dashboard shows live traffic, per-tenant denial rates and a burst playground.

## Features

- **Five algorithms, one engine** – `token_bucket`, `gcra`, `sliding_window` (weighted counter), `sliding_log` (exact), `fixed_window`, each with honest `Retry-After` hints.
- **Atomic multi-limit quotas** – "20 req/s burst 40 **and** 5000/hour" is evaluated in one Lua call. A request rejected by the hourly cap does not burn a token in the per-second bucket.
- **Bit-identical in-memory store** – the TypeScript reference implementation and the Lua script are kept in lock-step; a seeded fuzz suite asserts identical decisions for 2,000+ random operations.
- **Cluster-correct time** – the Redis store uses Redis `TIME` by default, so clock skew between gateway replicas can't loosen a limit.
- **Policies as data** – route patterns (`/api/**`, `/v1/:id/orders`), method filters, global or per-tenant scope, priorities, and identities (`api_key`, `tenant`, `ip`, `header:X-User-Id`).
- **Shadow mode** – evaluate a proposed policy against live traffic and count would-be denials without blocking anyone.
- **Per-policy fail modes** – `open`, `closed` (503) or `local` (per-instance in-memory fallback); the strictest mode among matched policies wins, with a 250 ms Redis timeout.
- **Standard headers** – IETF draft `RateLimit` / `RateLimit-Policy`, legacy `X-RateLimit-*`, and `Retry-After`.
- **Admin API** – tenants, hashed API keys (shown once, revocable), policy CRUD with optimistic concurrency (`version` → 409 on conflict), quota reset, `explain` dry-run, audit log.
- **Observability** – Prometheus `/metrics` (decision counters, latency histogram, store errors), cluster-wide per-minute stats batched into Redis, a live SSE stream, `/healthz` and `/readyz`.
- **Reverse proxy** – forwards method, path, query, headers and raw body; strips gateway credentials; maps upstream timeouts to 504 and failures to 502. Built-in mock upstream for offline demos.
- **Dashboard** – live chart, tenant table, policy editor, API key management, burst playground, audit trail.

## Architecture

```mermaid
flowchart LR
    C[Clients] -->|X-API-Key| LB[(Load balancer)]
    LB --> GA[Gateway replica A]
    LB --> GB[Gateway replica B]

    subgraph Gateway[Gateway replica Fastify]
      direction TB
      AUTH[API key cache<br/>SHA-256 lookup] --> MATCH[Policy cache<br/>compiled patterns, in memory]
      MATCH --> ENGINE[Decision engine<br/>fail modes, shadow eval]
      ENGINE --> PROXY[Reverse proxy]
      ENGINE --> MET[Metrics<br/>Prometheus + batched stats]
    end

    GA -.same as.- Gateway
    ENGINE -->|EVALSHA consume.lua<br/>1 round trip, all limits atomic| R[(Redis)]
    MET -->|HINCRBY pipeline, 1/s| R
    PROXY --> UP[Upstream API]

    ADMIN[Dashboard / Admin API] -->|CRUD + audit| PG[(Postgres<br/>tenants, keys, policies, audit_log)]
    ADMIN -->|PUBLISH qg:invalidate| R
    R -->|pub/sub reload| MATCH
    PG -->|load enabled policies| MATCH
```

**Request path.** The hot path does no Postgres I/O: API keys are resolved through a short-TTL cache, and every replica keeps compiled policies in memory. Matching enforce-mode policies are flattened into one list of limits and sent to Redis in a single `EVALSHA`. The script reads every limit's state (phase 1), and only if all of them have room writes the new state (phase 2). Shadow policies are evaluated in parallel on their own keys and never affect the response.

**Control path.** Admin writes go to Postgres in a transaction together with an audit row, then publish an invalidation on `qg:invalidate`. Every replica reloads its policy snapshot within milliseconds; a periodic refresh (default 30 s) covers any missed message, and if a reload fails the last good snapshot stays active.

### Repository layout

```
packages/limiter     Algorithms, Lua script, RedisStore, MemoryStore (framework-free, reusable)
apps/gateway         Fastify gateway: proxy, admin API, policy cache, metrics, migrations, seed
apps/dashboard       React 19 + Vite operator dashboard (served by the gateway at /dashboard/)
scripts/bench.ts     Redis store throughput/latency benchmark
```

## Tech stack

TypeScript 6 · Node.js 22 · Fastify 5 · Redis 7 (Lua, pub/sub) · PostgreSQL 17 · Zod 4 · React 19 · Vite 8 · Vitest 5 · ESLint 10 + Prettier · Docker Compose · GitHub Actions

## Quick start

### Option A: Docker Compose (two replicas + real upstream)

```bash
cp .env.example .env              # change ADMIN_TOKEN
docker compose up --build -d
docker compose exec gateway-a node apps/gateway/dist/seed.js   # prints two demo API keys
```

Replica A listens on `:8080` and replica B on `:8081`, both in front of a `traefik/whoami` upstream. Open <http://localhost:8080/dashboard/> and sign in with your `ADMIN_TOKEN`.

### Option B: local Node (verified)

Requires Node.js ≥ 22.12, plus PostgreSQL and Redis on localhost (`docker compose up -d postgres redis` works).

```bash
npm install
cp .env.example .env
npm run build      # limiter + gateway + dashboard
npm run seed       # migrates, creates tenants acme/globex + policies, prints API keys
npm run dev        # gateway on http://localhost:8080 (auto-runs migrations)
```

Try it (paste a key printed by the seed):

```bash
for i in $(seq 1 14); do curl -s -o /dev/null -w "%{http_code} " -H "x-api-key: $GLOBEX_KEY" localhost:8080/api/orders; done
# 200 200 200 200 200 200 200 200 200 200 429 429 429 429

curl -si -H "x-api-key: $GLOBEX_KEY" localhost:8080/api/orders | grep -i ratelimit
# ratelimit-policy: "free-api";q=10;w=1, "free-api";q=100;w=60, "global-per-ip";q=600;w=60
# ratelimit: "free-api";r=0;t=2

curl -s -H "authorization: Bearer $ADMIN_TOKEN" -X POST localhost:8080/admin/explain \
  -H 'content-type: application/json' -d '{"method":"GET","path":"/api/orders"}'
```

### Admin API overview

All `/admin/*` routes take `Authorization: Bearer $ADMIN_TOKEN`. An optional `X-Admin-Actor` header names the person in the audit log.

| Method & path                                          | Purpose                                                 |
| ------------------------------------------------------ | ------------------------------------------------------- |
| `GET/POST /admin/tenants`, `DELETE /admin/tenants/:id` | Manage tenants                                          |
| `POST /admin/tenants/:id/keys`                         | Issue an API key (plaintext returned once)              |
| `DELETE /admin/keys/:id`                               | Revoke a key (propagates to all replicas)               |
| `GET/POST /admin/policies`, `GET/PUT/DELETE …/:id`     | Policy CRUD; `PUT` requires the current `version`       |
| `POST /admin/policies/:id/reset`                       | Clear one caller's quota (`{"identity":"key:<id>"}`)    |
| `POST /admin/explain`                                  | Which policies and quota keys apply (consumes nothing)  |
| `GET /admin/stats?minutes=15`                          | Cluster-wide per-minute outcomes, total and per tenant  |
| `GET /admin/stream?token=…`                            | Server-sent events: last 60 s of this replica's traffic |
| `GET /admin/audit`                                     | Audit log                                               |

Example policy:

```json
{
  "tenantId": null,
  "name": "free-api",
  "methods": ["GET", "POST"],
  "pathPattern": "/api/**",
  "identity": "api_key",
  "limits": [
    { "algorithm": "gcra", "limit": 5, "windowMs": 1000, "burst": 10 },
    { "algorithm": "sliding_window", "limit": 100, "windowMs": 60000 }
  ],
  "mode": "enforce",
  "failMode": "open"
}
```

## Testing

```bash
npm run lint        # ESLint + Prettier check
npm run typecheck   # all workspaces
npm test            # unit + integration (needs Postgres and Redis on localhost)
npm run test:unit   # unit tests only, no services needed
npm run bench       # Redis store benchmark (run `npm run build` first)
```

81 tests across five suites:

- **Algorithm unit tests** – boundary bursts, weighted windows, exact log expiry, burst capacity, GCRA spacing, multi-limit atomicity, validation, eviction.
- **Redis ↔ memory parity** – a seeded fuzz test per algorithm (400 random timestamps and costs each) and an all-algorithms multi-limit run must produce identical decisions.
- **Concurrency** – 200 parallel requests over five Redis connections against a limit of 25 admit exactly 25.
- **Gateway integration** – real Postgres + Redis: 429s and headers, API key revocation, `REQUIRE_API_KEY`, **two replicas sharing a quota with policy changes propagating over pub/sub**, optimistic concurrency and audit trail, shadow-mode stats, fail-closed 503, quota reset, and a real upstream HTTP server for proxy fidelity, 502 and 504 handling.
- **Dashboard helpers** – parsing, aggregation and chart maths.

CI runs lint, typecheck, build and the full test suite against Postgres 17 and Redis 7 service containers, and builds the Docker image.

### Benchmark

`npm run bench` with 20k requests, 64 in flight and 1,000 distinct callers, against a local Redis 7 on a small cloud VM:

| Scenario                                    | Decisions/s |     p50 |    p99 |
| ------------------------------------------- | ----------: | ------: | -----: |
| token_bucket, 1 limit                       |     ~52,800 | 0.76 ms | 6.1 ms |
| gcra, 1 limit                               |     ~64,500 | 0.72 ms | 4.7 ms |
| sliding_log, 1 limit                        |     ~65,600 | 0.85 ms | 3.5 ms |
| 3 limits, atomic (bucket + sliding + fixed) |     ~37,800 | 1.58 ms | 4.2 ms |

Numbers are indicative; a single Redis core is the ceiling.

## Design decisions and trade-offs

- **Lua over `MULTI`/`WATCH`.** Optimistic transactions retry under contention, and hot keys are exactly where a rate limiter is contended. A script runs atomically with no retries and one round trip. The cost: all keys of one request must sit on one Redis Cluster slot (see roadmap).
- **All-or-nothing consumption.** Without it, a request rejected by the daily cap still burns per-second tokens, and clients get throttled by limits they never actually used.
- **Reference implementation in TypeScript.** Lua is hard to unit test. Writing every algorithm twice, with the same float operations in the same order, lets the fast in-memory suite cover the logic, while the parity fuzz test proves the Lua matches. It also gives the `local` fail mode identical semantics for free.
- **Redis server time.** Using one clock for the whole cluster matters more than avoiding one `TIME` call; injected time is still available for tests and simulation.
- **Policy keys don't include the version.** Editing a limit keeps a caller's current usage instead of handing everyone a fresh quota on every change. Switching algorithms uses a new key suffix, so stale state is never misread.
- **Metrics are batched.** Per-minute counters are buffered in memory and flushed once per second in one pipeline, so observability never doubles the per-request Redis load. The live SSE chart is per replica by design; cluster numbers come from `/admin/stats`.
- **Fail modes are per policy.** A login brute-force guard should fail closed; a generous read API should fail open. A global switch would force the wrong answer onto one of them.
- **Admin auth is a single bearer token.** That's fine for a self-hosted control plane behind a VPN; OIDC/RBAC is on the roadmap.

## Roadmap

- Redis Cluster support (hash-tag all of a request's limits to one slot)
- Weighted request cost (per route, or from response headers such as tokens used)
- Hierarchical quotas (organisation → team → key) and plan templates
- OIDC sign-in and role-based access for the admin API and dashboard
- Streaming proxy bodies and WebSocket upgrade passthrough
- OpenTelemetry traces; Grafana dashboard JSON
- Policy simulation: replay recorded traffic against a draft policy

## License

[MIT](LICENSE)
