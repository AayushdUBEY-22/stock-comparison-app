# Project Status — Stock Comparison App

Last updated: 2026-12-28 IST

## Completed phases
- Phase 1 — Audit + architecture (approved by owner 2026-12-28). `docs/ARCHITECTURE.md`
- Phase 2 — Standalone codebase + GitHub repository (accepted by owner on CI evidence)
  - Node 24 + TypeScript monorepo: `apps/web`, `apps/api`, `packages/domain`, `packages/db`
  - Fastify REST `/api/v1`, session auth, RBAC, tenant isolation, rate limiting
  - PostgreSQL schema + migration `0001_init.sql`, transactional outbox for alerts
  - Docker Compose (postgres, api, worker, web), README, `.env.example`, GitHub Actions
  - No Muse proprietary SDK/runtime dependency (grep-verified in CI)
  - Housekeeping: full-history secret scan clean; no personal financial data or DB
    dumps published; `package-lock.json` committed; CI on `npm ci` + npm cache;
    actions/checkout@v7 + actions/setup-node@v7; `/readyz` UUID fix documented
    in `docs/HOUSEKEEPING.md`

## Current phase
- Phase 3 implemented (owner-approved 2026-12-28): migration tooling + tests
  + dry-run on real export complete (`docs/PHASE3_REPORT.md`). Actual
  PostgreSQL load pending a target database (CI Compose is disposable);
  no deployment, original Muse app/DB untouched.

## Pending tasks
- Owner decision: licensed market-data provider vs Yahoo unofficial feed risk
- Owner decision: hosting provider (Phase 6) — no paid infra without approval
- Rotate/confirm the Alpha Vantage key row in the original Muse app DB if real

## Decisions required from owner
1. Data-source licensing direction before any public/commercial launch

## Tests and verification results
- Local: typecheck pass, build pass, 29/29 tests pass (21 prior + 8 Phase 3
  migration tests; financial maths,
  concurrent orders, idempotency, tenant isolation, outbox, migration integrity)
- CI run #5 (commit af5dc6d): build-test + docker-smoke SUCCESS
  https://github.com/AayushdUBEY-22/stock-comparison-app/actions/runs/52168669575
- Docker Compose clean-environment proof: CI docker-smoke (isolated DB,
  disposable credentials, /healthz + /readyz + web serving)
- Secret scan: clean (see docs/HOUSEKEEPING.md)

## Known risks
- Yahoo Finance unofficial endpoints: ToS/throttling risk, no SLA
- Alpha Vantage key sent as query parameter (provider requirement)
- Standalone catalog ~127 symbols vs 167 in Muse version; live search covers rest
- Auth hardening pending Phase 4 (CSRF tokens, Redis rate limiting)
- Original Muse app DB contains a plaintext Alpha Vantage key row (unverified)

## Repository
- https://github.com/AayushdUBEY-22/stock-comparison-app
- Visibility: PUBLIC (owner changed 2026-12-28, verified private=false)
- Default branch: main
- Latest commit at closure: af5dc6d3e1908bc23f70441a7ac693bebb7f5b4a (Update ci.yml)
- File manifest: 46 files after Phase 3 tooling/report

## Approval boundaries (standing)
- No phase starts without explicit owner approval
- No purchases, costs, visibility changes, DNS, or production deployment without approval
- Existing-data migrations require approved migration + rollback plan
- Original Muse app and database remain untouched until cutover approval
