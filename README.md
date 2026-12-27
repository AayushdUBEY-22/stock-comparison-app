# Stock Comparison App

Standalone, owner-controlled stock comparison application: Indian (NSE/BSE)
and international stocks segregated everywhere, live/last-session quotes with
per-stock source + timestamp labelling, transparent 0–100 momentum score with
verdict, named watchlists, stock detail with indicators, **paper trading**
(simulated virtual funds — ₹10,00,000 + $100,000, no real orders), GTT-style
price alerts with a transactional outbox, screener, Trend Coach vs
NIFTY/S&P 500, and a SIP what-if simulator.

**Not financial advice.** Trend scores are informational only.

No proprietary runtime dependency: Node.js LTS + TypeScript everywhere.
Clone → configure env → run on any cloud.

## Architecture

```
apps/web        React + Vite SPA (Overview/Markets/Compare/Portfolio/Coach/Alerts)
apps/api        Fastify REST API /api/v1/* + outbox worker (src/worker.ts)
packages/domain Pure logic: scoring, indicators, paper-trading maths, coach
packages/db     Drizzle PostgreSQL schema + SQL migrations
infra/          nginx config for the web container
docs/           ARCHITECTURE.md (audit + production design)
```

- Auth: session cookies (HttpOnly), scrypt password hashing, RBAC
  (owner/admin/user), tenant isolation by `user_id` on every user-owned row.
- Paper orders: atomic (Postgres transaction / in-memory mutex) with
  idempotency keys — concurrent buys cannot overdraw, duplicates dedupe.
- Alerts: trigger + outbox event commit in one transaction; the worker
  claims events (`FOR UPDATE SKIP LOCKED` on Postgres), executes the
  optional paper order exactly once, retries with backoff, dead-letters.
- Provider keys (optional Finnhub / Alpha Vantage): encrypted at rest
  (AES-256-GCM via `ENCRYPTION_KEY`), write-only via owner/admin settings,
  never returned except masked. The app works with **no key** via the
  Yahoo Finance public feed.

## Local setup (without Docker)

Requires Node.js 22 LTS.

```bash
npm install
cp .env.example .env        # set OWNER_EMAIL / OWNER_PASSWORD / SESSION_SECRET
npm run build
# terminal 1 — API on :8080 (in-memory store if DATABASE_URL is unset)
OWNER_EMAIL=owner@example.com OWNER_PASSWORD=change-me-please npm start
# terminal 2 — web dev server on :5173 (proxies /api to :8080)
npm run dev:web
```

Without `DATABASE_URL` the API uses an in-memory store (data lost on
restart) — fine for local dev and tests, **not** for production.

## Local setup (Docker Compose)

```bash
cp .env.example .env        # set OWNER_*, SESSION_SECRET, ENCRYPTION_KEY
npm install && npm run build   # builds apps/web/dist for the web container
docker compose up --build
# web: http://localhost:5173   api: http://localhost:8080/healthz
```

Compose starts Postgres 16 (migrations in `packages/db/migrations/` run via
initdb on first boot), the API, the outbox worker, and nginx serving the web
build with `/api` proxied to the API.

## Tests

```bash
npm run typecheck
npm test        # financial maths, concurrent orders, idempotency,
                # tenant isolation/IDOR, outbox exactly-once, migration integrity
npm run build
```

CI (`.github/workflows/ci.yml`) runs typecheck + tests + build, greps for
proprietary runtime references, and smoke-tests `docker compose up` against
`/healthz` and `/readyz`.

## Deployment notes (Phase 6+, not done in Phase 2)

- Any Docker host works: build the image, run API + worker with
  `DATABASE_URL` pointing at managed Postgres, serve `apps/web/dist`
  statically with `/api` proxied to the API.
- Set strong `OWNER_PASSWORD`, `SESSION_SECRET`, `ENCRYPTION_KEY`
  (64 hex chars) via the platform secret manager. Never commit `.env`.
- Apply migrations explicitly in production:
  `psql "$DATABASE_URL" -f packages/db/migrations/0001_init.sql`
- Backups: enable provider PITR or scheduled `pg_dump`; test restores.
- Rollback: redeploy the previous image tag; migrations are expand/contract.

## Data licensing — read before public/commercial launch

The no-key primary source is Yahoo Finance's **unofficial** public endpoints:
no SLA, possible throttling/blocking of datacenter IPs, and terms that may
not permit redistribution. Finnhub (free tier is US-only) and Alpha Vantage
(free quota ~25 calls/day) are optional key-based extras. A public or
commercial launch should budget for a licensed market-data provider.
Prices are always labelled with source, timestamp and
live/delayed/closed state; estimated or unavailable prices are never
presented as live.

## Phase status

Phase 2 (standalone codebase + private GitHub repo) — see
`docs/ARCHITECTURE.md` for the full audit, phased plan and gates.
Production deployment, staging, domain/DNS and paid infrastructure are
**not** part of Phase 2 and require explicit owner approval.
