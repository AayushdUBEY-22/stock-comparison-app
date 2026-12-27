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
- Phase 4 implemented (owner-approved 2026-12-28): security/auth hardening
  complete per `docs/PHASE4_PLAN.md` defaults; report in `docs/PHASE4_REPORT.md`.
  Phase 3 distinction preserved: migration code complete + dry-run verified,
  actual PostgreSQL load NOT performed (no target DB); migration 0002 additive.
  No deployment, no Redis/paid infra, original Muse app/DB untouched.
  STOP after Phase 4 — Phase 5 needs explicit owner approval.

## Pending tasks
- Owner: add CI steps `npm run scan:secrets` + `npm run audit:security` to ci.yml
  (integration cannot push workflows)
- Owner decision: licensed market-data provider vs Yahoo unofficial feed risk
- Owner decision: hosting provider (Phase 6) — no paid infra without approval
- Rotate/confirm the Alpha Vantage key row in the original Muse app DB if real

## Decisions required from owner
1. Data-source licensing direction before any public/commercial launch

## Tests and verification results
- Local: typecheck pass, build pass, 57/57 tests pass (29 prior + 28 Phase 4
  security tests: hashing/rehash, sessions, CSRF, IDOR, privilege escalation,
  rate limits, reset, financial races, audit redaction)
- Secret scan clean; npm audit script ready (sandbox registry blocks audit API)
- CI run #5 (commit af5dc6d): build-test + docker-smoke SUCCESS
  https://github.com/AayushdUBEY-22/stock-comparison-app/actions/runs/52168669575
- Docker Compose clean-environment proof: CI docker-smoke (isolated DB,
  disposable credentials, /healthz + /readyz + web serving)
- Secret scan: clean (see docs/HOUSEKEEPING.md)

## Known risks
- Yahoo Finance unofficial endpoints: ToS/throttling risk, no SLA
- Alpha Vantage key sent as query parameter (provider requirement)
- Standalone catalog ~127 symbols vs 167 in Muse version; live search covers rest
- CI audit/secret-scan workflow steps need owner-applied ci.yml edit (scripts ready)
- Argon2id deferred pending dependency review; email reset delivery pending cost decision
- Original Muse app DB contains a plaintext Alpha Vantage key row (unverified)

## Repository
- https://github.com/AayushdUBEY-22/stock-comparison-app
- Visibility: PUBLIC (owner changed 2026-12-28, verified private=false)
- Default branch: main
- Latest commit at closure: af5dc6d3e1908bc23f70441a7ac693bebb7f5b4a (Update ci.yml)
- File manifest: 52 files after Phase 4 (incl. 0002 migration, reset CLI, security tests, scan script)

## Approval boundaries (standing)
- No phase starts without explicit owner approval
- No purchases, costs, visibility changes, DNS, or production deployment without approval
- Existing-data migrations require approved migration + rollback plan
- Original Muse app and database remain untouched until cutover approval

- Phase 4 CI security closure: scan:secrets + audit:security added as CI build-test steps (owner commits ci.yml; integration lacks workflows scope). Secret scan clean locally; npm audit runs in GitHub CI only.
