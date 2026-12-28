# Phase 6 — Staging Deployment Package

Status: **package ready, launch pending owner account click.** No paid
infrastructure, no production deployment. Staging exists to prove the full
stack (real Postgres, real migration load + verify, real login) before any
Phase 7/8 production decision.

## Topology (why single-service)

Compose runs 4 services (postgres, api, worker, nginx web). Render's free
tier has **no free background worker**, and splitting web/API across origins
would break the SameSite=Lax session cookie. So staging runs **one free
Docker web service + one free Postgres**, with the API in single-service
mode (all opt-in env flags, compose/CI topology unchanged):

| Flag | Effect |
|---|---|
| `SERVE_STATIC_WEB=1` | API serves built `apps/web/dist` same-origin + SPA fallback; `/api/*` 404s stay JSON |
| `RUN_MIGRATIONS_ON_BOOT=1` | Applies idempotent `packages/db/migrations/*.sql` on boot (Render PG has no compose initdb) |
| `RUN_WORKER_IN_PROCESS=1` | Outbox processing + security purge inside API process (claims are SKIP LOCKED, safe) |

## Free-tier limits (checked Dec 2026 — verify current terms at render.com)

- Web service: 0.1 CPU / 512 MB RAM, **spins down after 15 min idle**
  (~1 min wake), 750 free instance hours/workspace/month.
  In-process worker pauses while asleep; outbox/alerts catch up on wake
  (alert evaluation also runs on portfolio load). Nothing is lost.
- Postgres: 1 GB, **no backups, expires 30 days after creation**; 14-day
  grace to upgrade, then deleted with data. Treat staging data as disposable.
- Cost: ₹0 / $0. No card required for free tier at time of writing.

## Owner launch steps (Render, ~10 minutes)

1. Create/log in to a Render account (render.com), Hobby (free) workspace.
2. Dashboard → **New → Blueprint** → connect GitHub → select
   `AayushdUBEY-22/stock-comparison-app`. Render reads `render.yaml`.
3. When prompted for `sync: false` values, enter:
   - `ENCRYPTION_KEY` — exactly 64 hex chars. Generate on your machine:
     `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
     Save it in your password manager; changing it later makes stored
     provider keys undecryptable.
   - `OWNER_EMAIL` — your login email.
   - `OWNER_PASSWORD` — **≥16 characters** (boot refuses weak passwords in
     production). Save in password manager.
   - `FINNHUB_API_KEY` / `ALPHA_VANTAGE_API_KEY` — leave blank; add later
     via the app's owner-only settings UI if wanted.
   `DATABASE_URL` and `SESSION_SECRET` are wired/generated automatically.
4. **Apply** the blueprint. First build takes a few minutes (Docker build of
   the monorepo). The service URL will be
   `https://stock-comparison-app-staging.onrender.com` (or similar).
5. Open the URL (first hit after idle takes ~1 min to wake). Log in with
   `OWNER_EMAIL` / `OWNER_PASSWORD`. Owner account is seeded only when zero
   users exist.
6. **After first successful login:** Render Dashboard → service →
   Environment → delete `OWNER_EMAIL` and `OWNER_PASSWORD` (bootstrap vars
   are no longer needed; the account persists in the DB).

## Migration load + verify against staging (Phase 3 actual load)

This is where the Phase 3 migration code finally runs against a real
PostgreSQL. From your own machine (repo cloned, `npm ci && npm run build`):

1. Get the **External Database URL** from Render Dashboard → sca-staging-db
   → Connect. Keep it secret; never commit it.
2. Get your owner user UUID: Render Dashboard → sca-staging-db → (or via
   `psql "$DATABASE_URL" -c "select id,email,role from users;"`).
3. Export file: the Phase 3 export JSON (kept outside the repo; regenerate
   if stale — it contains personal data, never commit it).
4. Dry-run first:
   `node apps/api/dist/migrate-cli.js <export.json> --dry-run`
5. Load (idempotent, single transaction, safe to re-run):
   ```bash
   DATABASE_URL='<external-url>' MIGRATION_OWNER_ID='<owner-uuid>' \
     node apps/api/dist/migrate-cli.js <export.json>
   ```
6. Verify parity (read-only; exit 1 on mismatch):
   ```bash
   DATABASE_URL='<external-url>' MIGRATION_OWNER_ID='<owner-uuid>' \
     node apps/api/dist/migrate-cli.js <export.json> --verify
   ```
7. Provider keys are **not** imported (by design): re-enter the Alpha
   Vantage key in the app's owner settings if you still want it — and rotate
   the original key first if it was real (see STATUS.md known risks).

## Smoke checklist

- [ ] `GET /healthz` → `{"ok":true,"store":"postgres"}`
- [ ] `GET /readyz` → `{"ok":true}`
- [ ] `/` loads the UI; hard-refresh on a tab route still loads (SPA fallback)
- [ ] Login works; wrong password rejected; logout works
- [ ] Catalog shows Indian 90 / International 77 segregation; search finds a
      non-catalog symbol
- [ ] Comparison verdict renders with source/asOf labels (Yahoo feed)
- [ ] Watchlist create/rename/add/remove; paper buy/sell updates cash +
      holdings; duplicate order submit does not double-execute
- [ ] GTT alert create; Trend Coach + SIP simulator render
- [ ] After migration load: comparison symbols, watchlist, wallet balances
      match the export; `--verify` exits 0
- [ ] Registration is closed (register attempt rejected in production mode)

## Rollback

Staging rollback = delete the staging services (Render Dashboard → service →
Settings → Delete; same for the database), or revert the blueprint commit
and redeploy. No production data exists here; the original Muse app/DB
remain untouched and authoritative until a Phase 8 cutover decision.

## Alternative: any Docker host / VPS

The same image runs anywhere Docker does:

```bash
docker build -t stock-comparison-app .
docker run -d --name sca -p 8080:8080 \
  -e NODE_ENV=production -e DATABASE_URL='postgres://…' \
  -e SESSION_SECRET='…' -e ENCRYPTION_KEY='<64 hex>' \
  -e OWNER_EMAIL='…' -e OWNER_PASSWORD='<16+ chars>' \
  -e SERVE_STATIC_WEB=1 -e RUN_MIGRATIONS_ON_BOOT=1 \
  -e RUN_WORKER_IN_PROCESS=1 \
  stock-comparison-app
```

Put a TLS reverse proxy (Caddy/nginx) in front for HTTPS — production
cookies are `Secure` + `__Host-` prefixed and require HTTPS (localhost
excepted by browsers). Or keep the full 4-service topology with
`docker compose up` (separate worker + nginx) on any VPS; that remains the
reference production shape.

## What staging does NOT prove

- Always-on behaviour, performance under load, or alert timeliness while
  the free service sleeps.
- Backup/restore (free PG has none) — Phase 7 must test restore on a
  backed-up database before production.
- Yahoo unofficial-feed reliability from cloud IPs (throttling possible;
  watch staging logs). Licensed provider decision still open.
