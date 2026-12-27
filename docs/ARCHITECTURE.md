# Stock Comparison App — Production Architecture (Phase 1)

Status: AUDIT COMPLETE, ARCHITECTURE AWAITING OWNER APPROVAL
Date: 2026-12-28 (Asia/Kolkata)
Rule: No destructive migration, no production cutover, no paid hosting,
no credential exposure without explicit owner approval.

## 1. Audit verdict (evidence-based)

Current app: React 19 SPA + 20 typed server actions + Drizzle/SQLite
(4 migrations), hosted on Muse's proprietary runtime.
Render clean, mobile pass, no console errors in private single-user use.

Not production-ready for public/independent deployment because:
- Hard coupling to @hatch/space-sdk (file:/opt dependency, ctx.db,
  ctx.viewer.isOwner, ctx.tool.finance_ticker, refreshEach).
  No HTTP server entrypoint, Dockerfile, README, .env.example, tests, CI.
- No authentication, no user_id, single global dataset.
  addStock/removeStock/refreshQuotes mutate without owner check;
  getBrokerage/getTrendCoach expose portfolio/watchlists/alerts to any viewer.
  Read actions have write side-effects (alert check can execute paper orders).
- Finnhub/Alpha Vantage keys stored plaintext in SQLite meta table.
  Key-entry UI rendered to every viewer (likely content-review trigger;
  exact review reason not provided by platform). No hardcoded credential
  exposure found; only masked last-4 returned.
- No FKs/CHECKs, money as REAL, schema/migration drift on one unique index,
  no backup/PITR/export evidence, no rate limiting, non-transactional
  paper orders, unlocked alert triggering.
- Primary data source is Yahoo Finance unofficial endpoints:
  no SLA, ToS/redistribution risk, cloud-IP throttling risk.

## 2. Target architecture (owner-controlled, Muse-independent)

```
Browser (React SPA, preserved UI/workflows)
   |  HTTPS, secure session cookie
   v
API server (Node/Bun + Hono or Fastify, REST /api/v1/*)
   |-- Auth module (sessions, RBAC: owner/admin/user)
   |-- Domain modules: catalog, comparison/scoring, watchlists,
   |   paper trading, alerts, trend coach, screener
   |-- Provider adapters: Yahoo (no-key), Finnhub, Alpha Vantage,
   |   (future licensed provider) with source labelling + staleness
   |-- Rate limiting, audit log, structured logs, /healthz /readyz
   v
PostgreSQL (managed; Neon/Supabase/Railway-class)
   - user_id on every user-owned row, FKs, CHECKs, indexes
   - money as NUMERIC(18,4) / integer minor units
   - encrypted provider credentials (AES-GCM, key from secret manager)
   - automated backups + tested restore
Background worker (same image, separate process):
   - scheduled quote refresh, alert evaluation with claim/lock,
     idempotent paper-order execution
```

Separation: apps/web (React), apps/api (REST), packages/domain
(scoring/indicators/paper-trading rules, pure + unit-tested),
packages/db (Drizzle schema + migrations), infra/ (Docker, compose,
GitHub Actions). Clone -> cp .env.example .env -> docker compose up
must work on any cloud.

## 3. API design (versioned REST, server-side authorisation on every route)

- POST /api/v1/auth/login|logout, GET /api/v1/auth/me
- GET  /api/v1/catalog?market=IN|INTL   GET /api/v1/search?q=
- GET  /api/v1/comparison              POST/DELETE /api/v1/comparison/:symbol
- GET  /api/v1/stocks/:symbol/detail?range=1M|3M|6M|1Y
- CRUD /api/v1/watchlists[/:id/items]
- GET  /api/v1/portfolio               POST /api/v1/portfolio/orders (Idempotency-Key)
- POST /api/v1/portfolio/basket        POST /api/v1/portfolio/reset
- CRUD /api/v1/alerts
- GET  /api/v1/coach
- PUT  /api/v1/settings/data-source    (owner/admin only; keys write-only,
                                        never returned except masked status)
Every handler: authn -> authz (role + tenant user_id) -> zod validation
-> domain service -> transaction where money/state changes.
Frontend checks are UX only, never security.

## 4. Database migration plan

1. Export current SQLite data (watchlist, snapshots, named watchlists,
   wallets, holdings/orders/alerts, settings) to a versioned JSON/CSV
   snapshot; keep original DB untouched as recoverable backup.
2. New Postgres schema with user_id, FKs, CHECKs, unique constraints,
   indexes (alerts(user_id,status), orders(user_id,created_at), etc.).
3. Import under owner's user_id; validate row counts, wallet balances,
   watchlist contents before/after; checksum report.
4. Provider keys: do NOT migrate plaintext blindly. Re-enter into
   secret manager / encrypted column; rotate any key that may have
   been exposed. Never commit DB dumps or .env to GitHub.

## 5. Financial reliability

- Paper orders: single DB transaction, conditional wallet debit,
  unique idempotency key per order, holdings upsert, order row —
  all-or-nothing. No duplicate/double-spend under concurrency.
- Alerts: worker claims due alerts with SELECT ... FOR UPDATE SKIP LOCKED;
  trigger + optional paper order in one transaction, exactly once.
- Every price carries {source, asOf, marketState: live|delayed|closed,
  simulated: boolean}. Estimated/unavailable is never shown as live.
- Data-source attribution in UI; licensing check before public/commercial
  launch (Yahoo unofficial = personal-use risk acceptance or licensed feed).

## 6. Security

- Keys only in env/secret manager or AES-GCM encrypted at rest;
  never in frontend, logs, GitHub, or API responses (masked status only).
- Session cookies HttpOnly/Secure/SameSite, CSRF protection, RBAC,
  tenant isolation tests (IDOR, privilege escalation, cross-user access),
  rate limiting per IP+user, audit log for auth/settings/orders,
  secure error envelope (no raw provider errors to clients).
- Dependency audit in CI; OWASP checklist in Phase 7.

## 7. DevOps

- Docker multi-stage image (web+api+worker), docker-compose for local.
- GitHub Actions: typecheck, unit/integration tests, dependency audit,
  build image, deploy staging on merge, production on tagged release
  with manual approval.
- Environments: dev (local compose), staging, production — separate DBs
  and secrets. Health checks, structured JSON logs, uptime/error alerts.
- Automated DB backups (provider PITR or pg_dump schedule) with
  restore drill in Phase 7. Rollback: previous image tag + migration
  policy (expand/contract, no destructive down-migrations in prod).

## 8. Phases and gates

Phase 1 Audit + architecture approval  <- CURRENT GATE
Phase 2 Standalone codebase + GitHub repo (README, .gitignore, .env.example)
Phase 3 Backend + Postgres replatform
Phase 4 Security + authentication + tenant isolation
Phase 5 Feature parity + data migration verification
Phase 6 Staging deployment
Phase 7 Security + production-readiness verification (incl. restore drill)
Phase 8 Production deployment — only after explicit owner approval

Each phase reports: completed, pending, test evidence, risks.
No completion claim without evidence.

## 9. Cost estimate (personal scale, unverified, no purchase authorised)

Managed host + managed Postgres free/low tiers: roughly $0-25/month.
Domain optional. Licensed market data, if chosen, is the main cost driver
and needs a separate owner decision.

## 10. Open owner decisions

1. Approve this architecture to start Phase 2?
2. GitHub repo: name + public or private? (Recommend private initially.)
3. Hosting provider preference (e.g. Render / Railway / Fly.io / VPS)?
4. Single-owner auth first, or multi-user from day one?
5. Data licensing: accept Yahoo unofficial risk for personal use,
   or budget for a licensed provider before public launch?
