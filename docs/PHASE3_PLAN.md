# Phase 3 Plan — PostgreSQL Migration (PLAN ONLY, not implemented)

Status: awaiting explicit owner approval. No Phase 3 code has been written.

## Goal
Move existing user data from the Muse app's SQLite database into the standalone
PostgreSQL schema, with verified integrity and a tested rollback, while the
original app/database stay untouched and recoverable.

## Source data (from Phase 1 audit, read-only)
SQLite, 9 app tables, 4 migrations. At audit: watchlist 5, snapshots 5,
meta 6, named_watchlists 1, items 4, paper_wallets 2, holdings/orders/alerts 0.
No FKs/CHECKs in source; money as REAL; history as JSON blob; schema drift on
named_watchlist_items unique index; provider key stored plaintext in meta.

## Target
`packages/db/migrations/0001_init.sql` schema (already CI-verified via Compose):
users/sessions, comparison_items, watchlists/items, snapshots, paper wallets/
holdings/orders (idempotency UNIQUE), alerts, outbox_events, provider_settings,
audit_log. user_id FKs + cascade, CHECK constraints, NUMERIC money, indexes.

## Steps (single execution cycle once approved)
1. Export: read-only snapshot of source SQLite via Muse artifact export path;
   checksum + row counts recorded. Source never modified.
2. Transform script (idempotent, dry-run first):
   - Create owner user; map all rows to that user_id
   - REAL money -> NUMERIC(18,4) with rounding audit report
   - JSON history blobs -> normalized snapshot rows (or archived as-is with note)
   - meta provider keys -> provider_settings AES-256-GCM encrypted; plaintext
     never written to disk/logs/Git. Key validity confirmed with owner first;
     recommend rotation before import.
   - Timestamps normalized to timestamptz (Asia/Kolkata source assumption stated)
3. Load into isolated Postgres (local Compose first, never production first):
   single transaction; FK/CHECK violations abort with report.
4. Verification: row-count parity per table, checksum of key aggregates
   (wallet balances, holdings qty/cost), referential integrity queries,
   app smoke test against migrated DB (login, comparison, portfolio, alerts),
   existing 21-test suite + new migration tests (idempotent re-run, rollback).
5. Rollback: target DB is disposable until cutover; rollback = discard target,
   source remains authoritative. Post-cutover rollback plan defined before any
   production step (separate approval).
6. Documentation: migration report with counts, transforms, anomalies;
   STATUS.md updated; commit + CI green required.

## Destructive / irreversible operations
- None in this plan as scoped: source is read-only, target is a fresh isolated
  database. Anything touching the original app/DB or production requires a
  separate explicit approval and is out of scope here.

## Risks
- Source schema drift may hide duplicate/orphan rows -> dry-run report first
- REAL->NUMERIC rounding differences -> aggregate reconciliation tolerance stated
- Plaintext provider key handling -> encrypt in-memory during transform only
- Catalog difference (127 vs 167 symbols) may orphan watchlist symbols ->
  report unmapped symbols, keep rows, resolve via live search

## Approval needed
Owner approval to implement this plan. Hosting/production decisions remain
separate later phases.
