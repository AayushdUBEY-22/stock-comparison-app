# Phase 3 Report — PostgreSQL Migration Tooling (2026-12-28)

Approved by owner 2026-12-28. Original Muse app/database untouched.
No deployment. No secrets or personal export data committed.

## Implemented
- `packages/db/src/migrate-export.ts` — pure transform + validation
  (symbol format, INR/USD only, non-negative money rounded to NUMERIC 4dp,
  dedupe, comparison limit 10) and `loadTargetRows`: parameterized,
  idempotent upserts in a single BEGIN/COMMIT transaction (ROLLBACK on error).
  Watchlists/alerts use guarded inserts (no unique name constraint in schema).
- `apps/api/src/migrate-cli.ts` — CLI (pg lives in apps/api):
  `node apps/api/dist/migrate-cli.js <export.json> --dry-run` prints report;
  load mode requires `DATABASE_URL` + `MIGRATION_OWNER_ID` (target owner uuid;
  owner row must already exist). Export file must stay outside the repo.
- `packages/db/test/migrate.test.ts` — 8 tests: real-shape counts, dedupe/
  anomalies, limit, invalid currency/money rejection, rounding,
  provider needs-reentry, idempotent re-run against a fake executor,
  rollback on error.

## Provider keys
Alpha Vantage was configured in the source but its value is not exportable
(masked only). Migration records it as **needs-reentry**: provider_settings
row is created with NULL keys and `ON CONFLICT DO NOTHING`, so a key the
owner re-enters in the target is never overwritten. No key was invented,
imported, logged, or committed. Owner must re-enter (ideally rotate) it.

## Dry-run on real export (2026-12-28, file kept outside repo)
Counts: comparisonItems 5, watchlists 1, watchlistItems 4, wallets 2
(INR 1000000.0000, USD 100000.0000), holdings 0, orders 0, alerts 0.
Anomalies: none. Provider needs-reentry: alpha_vantage.
Note: `startingCash` is validated/reported but `paper_wallets` has no
starting-cash column, so only current cash is loaded.

## Verification
- `npm run typecheck` pass; `npm test` 29/29 pass (21 prior + 8 new);
  `npm run build` pass.
- Actual PostgreSQL load NOT yet executed: no target database exists yet
  (CI Compose stack is disposable). Load is exercised against a fake
  executor in tests; first real load happens against the Phase 6/staging
  database or a local Compose Postgres, then counts re-verified there.

## Rollback
Target is a fresh isolated database until cutover; rollback = discard target,
source remains authoritative. Load is idempotent, so a partial/failed run
rolls back its transaction and can simply be re-run.
