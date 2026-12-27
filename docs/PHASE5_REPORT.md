# Phase 5 Report — Feature Parity + Data Migration Tests (2026-12-28)

Owner-approved 2026-12-28. No deployment, no paid infra, no destructive ops,
original Muse app/database untouched, no actual production data migration.
Phase 3 distinction preserved: migration code complete + dry-run verified,
actual PostgreSQL load NOT performed (no target DB yet).

## Feature parity matrix (standalone vs original Muse app)

| Original feature | Standalone | Evidence |
|---|---|---|
| Tabs Overview/Markets/Compare/Portfolio/Coach/Alerts | ✅ all six | `apps/web/src/App.tsx` tab bar |
| Indian/International segregation everywhere | ✅ catalog, search, comparison, watchlists, movers grouped IN/INTL | API payloads split `indian`/`international`; parity test |
| Catalog 167 (90 IN INR / 77 INTL) | ✅ **fixed in Phase 5** (was 130: 61/69) | +29 IN, +9 INTL well-known symbols; dead `SQ` removed (XYZ kept); parity test asserts 90/77/167, no dupes, market tag = suffix |
| Screener | ✅ Markets tab filter | App.tsx screener select |
| Search beyond catalog (grouped) | ✅ Yahoo search, IN/INTL split, priced results only | `GET /api/v1/search` |
| Comparison (max 10) + strongest verdict | ✅ momentum score, reasons/cautions, combined verdict | `GET/POST/DELETE /api/v1/comparison`; limit test |
| Stock detail: chart + SMA/EMA/Bollinger/RSI/MACD, 52w | ✅ bars + indicators, 1mo–1y ranges | `GET /api/v1/stocks/:symbol/detail` |
| Named watchlists (create/add/remove/delete) | ✅ + **rename added in Phase 5** (was missing vs original `renamewatchlist`) | `PUT /api/v1/watchlists/:id`, store memory+PG, web Rename button; IDOR test |
| Paper trading ₹10L + $100k, holdings P&L, order book, basket, reset | ✅ simulated-labelled, atomic, idempotent | portfolio endpoints; Phase 2/4 tests |
| GTT-style alerts (+ optional paper order) | ✅ transactional outbox, exactly-once | alerts endpoints; outbox tests |
| Trend Coach vs NIFTY/S&P 500, nudges | ✅ | `GET /api/v1/coach` |
| SIP what-if simulator | ✅ assumed return labelled | `POST /api/v1/simulate/sip` |
| Data-source settings (Auto/Yahoo/Finnhub/Alpha Vantage keys) | ✅ owner/admin only, keys encrypted write-only masked | settings endpoints; Phase 4 tests |
| Source/asOf/live-delayed-closed labelling, no fake prices | ✅ | `market.ts` quote contract |
| Auth/RBAC/tenant isolation (standalone-only upgrade) | ✅ Phase 4 | security tests |

Known intentional differences: standalone catalog packs differ in grouping
names; no built-in fallback price dataset (provider failure = labelled
error/unavailable, never invented prices — stricter than original).

## Data migration verification (new)
- `verifyMigration(rows, snapshot)` in `packages/db/src/migrate-export.ts` —
  pure parity check: comparison symbols, watchlists+items, wallet cash
  (4dp-exact), holdings, order idempotency keys, alerts, provider_settings
  row presence. Provider key *presence* is reported, never a mismatch
  (owner re-entry after migration is expected; migration writes NULL keys).
- `fetchTargetSnapshot(exec, ownerId)` — read-only target queries;
  selects `key_encrypted IS NOT NULL` booleans only, never key values.
- CLI: `migrate-cli <export.json> --verify` (needs DATABASE_URL +
  MIGRATION_OWNER_ID) prints JSON checks, exit 1 on mismatch. Read-only.
- Tests (`packages/db/test/verify.test.ts`, 5): exact-match pass; missing
  symbol/wallet drift/missing alert flagged; re-entered key OK vs missing
  provider row flagged; snapshot SQL never selects key values; partial
  failure mid-load → ROLLBACK, no COMMIT, re-run identical single-TX.
  (Existing Phase 3 tests already cover idempotent re-run, rollback,
  anomalies, needs-reentry.)

## Parity tests (new)
`apps/api/test/parity.test.ts` (5): catalog 90/77/167 + segregation +
no dead/duplicate symbols; all 25 documented parity endpoints exist and
return 401 unauthenticated; comparison limit 10 + duplicate no-op;
watchlist rename owner-only/IDOR-safe.

## Verification evidence
- `npm run typecheck` pass · `npm test` **67/67 pass** (57 prior + 10 new)
- `npm run build` pass · `npm run scan:secrets` clean (45 files)
- CI verification happens on push by parent/owner flow.

## Pending / risks
- Actual PostgreSQL load + `--verify` against a real target: still pending a
  target database (Phase 6 staging, needs owner hosting decision/approval).
- Yahoo unofficial feed ToS/throttling risk unchanged; licensed provider
  decision still open before public/commercial launch.
- Alpha Vantage key in original Muse DB: rotate/re-enter still pending.
- Argon2id + email reset delivery: deferred decisions unchanged.
- STOP after Phase 5 — Phase 6 (staging) needs explicit owner approval.
