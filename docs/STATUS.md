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
- Phase 6 staging package ready (owner-approved 2026-12-28, "Do it"):
  `render.yaml` Blueprint (free Docker web service + free Postgres,
  single-service mode) + `docs/PHASE6_STAGING.md` launch checklist.
  Single-service flags added (default off, compose/CI unchanged):
  `SERVE_STATIC_WEB`, `RUN_MIGRATIONS_ON_BOOT`, `RUN_WORKER_IN_PROCESS`.
  **Actual staging launch pending owner Render account click** — no account
  created from here, no paid infra, no production deployment.
  Phase 3 distinction preserved: migration code complete + dry-run verified,
  actual PostgreSQL load NOT performed yet — it happens against the staging
  DB after launch (`migrate-cli` load + `--verify`, steps in PHASE6 doc).
- Phase 5 implemented (owner-approved 2026-12-28): feature parity + data
  migration tests complete; report in `docs/PHASE5_REPORT.md`. Catalog now
  167 (90 IN / 77 INTL, dead SQ removed), watchlist rename added,
  `verifyMigration` + `migrate-cli --verify` parity check added.
  No deployment, no paid infra, original Muse app/DB untouched.

## Pending tasks
- Owner: launch staging via Render Blueprint (docs/PHASE6_STAGING.md),
  then run migration load + `--verify` against staging DB
- Owner decision: licensed market-data provider vs Yahoo unofficial feed risk
- Rotate/confirm the Alpha Vantage key row in the original Muse app DB if real

## Decisions required from owner
1. Data-source licensing direction before any public/commercial launch

## Tests and verification results
- Local: typecheck pass, build pass, 74/74 tests pass (67 prior + 7 Phase 6
  single-service staging tests); single-service live smoke verified locally
  (healthz, UI at /, SPA fallback, JSON API 404); render.yaml parses
- Secret scan clean; npm audit script ready (sandbox registry blocks audit API)
- CI run #5 (commit af5dc6d): build-test + docker-smoke SUCCESS
  https://github.com/AayushdUBEY-22/stock-comparison-app/actions/runs/52168669575
- Docker Compose clean-environment proof: CI docker-smoke (isolated DB,
  disposable credentials, /healthz + /readyz + web serving)
- Secret scan: clean (see docs/HOUSEKEEPING.md)

## Known risks
- Yahoo Finance unofficial endpoints: ToS/throttling risk, no SLA
- Alpha Vantage key sent as query parameter (provider requirement)
- Argon2id deferred pending dependency review; email reset delivery pending cost decision
- Original Muse app DB contains a plaintext Alpha Vantage key row (unverified)

## Repository
- https://github.com/AayushdUBEY-22/stock-comparison-app
- Visibility: PUBLIC (owner changed 2026-12-28, verified private=false)
- Default branch: main
- Latest commit at closure: af5dc6d3e1908bc23f70441a7ac693bebb7f5b4a (Update ci.yml)
- File manifest: 55 files after Phase 5 (incl. PHASE5_REPORT, verify + parity tests)

## Approval boundaries (standing)
- No phase starts without explicit owner approval
- No purchases, costs, visibility changes, DNS, or production deployment without approval
- Existing-data migrations require approved migration + rollback plan
- Original Muse app and database remain untouched until cutover approval

- Phase 4 CI security closure: scan:secrets + audit:security added as CI build-test steps (owner commits ci.yml; integration lacks workflows scope). Secret scan clean locally; npm audit runs in GitHub CI only.
