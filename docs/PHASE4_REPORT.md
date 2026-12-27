# Phase 4 Report — Security & Authentication (implemented 2026-12-28)

Owner-approved implementation of `docs/PHASE4_PLAN.md` documented defaults.
Original Muse app/DB untouched; no Phase 3 data load performed (code complete,
actual PostgreSQL load still pending a target DB); no Redis/paid infra; no deploy.

## Implemented
- **Hashing:** scrypt pinned `N=32768,r=8,p=1` recorded in stored format;
  legacy Phase 2 hashes verify and transparently rehash on login; dummy-verify
  timing equalization; password policy 12–128; generic duplicate-email error;
  registration mode env (default closed in production, open in dev).
- **Sessions:** absolute 30d + idle 7d (sliding, hourly touch), rotation on
  login (pre-login session revoked), cap 10/user (oldest revoked),
  `GET/DELETE /auth/sessions`, `POST /auth/logout-all`, logout audit.
  Cookies: HttpOnly + SameSite=Lax + Path=/; Secure in production (or
  `COOKIE_SECURE=true`); `__Host-` prefix in production.
- **CSRF:** synchronizer token bound to session (hash stored), `sca_csrf`
  cookie + `x-csrf-token` header required on all state-changing cookie
  requests, constant-time compare, Origin check defense-in-depth. Web SPA sends it.
- **API security:** security headers (nosniff, DENY framing, no-referrer, CSP,
  HSTS in prod, no-store on API), CORS exact-origin allowlist env (empty =
  same-origin, no headers), 64 KiB body limit, strict Zod bodies.
- **Rate limiting:** PostgreSQL fixed-window counters (`rate_limits`, atomic
  upsert) with in-memory fallback for local/test; classes auth 10/15min
  IP+email (fail-closed), market-data 60/min/user, orders 30/min/user,
  general API 300/min/user; 429 + Retry-After.
- **Authorization:** owner-only role management endpoint, audited, target
  sessions revoked; IDOR returns 404; cross-tenant test matrix.
- **Audit:** register/login/login_failed/logout/logout_all/password_reset/
  bootstrap/role.changed/settings/alert/paper events; allowlisted metadata
  sanitizer (secrets structurally cannot be logged); ip + user-agent hash;
  180-day retention purge in worker (also expired sessions/resets/rate windows).
- **Password reset:** CLI-assisted (`apps/api/src/reset-password-cli.ts`),
  hashed single-use 30-min tokens, generic request response, all sessions
  revoked on redeem. No email provider (owner cost decision pending).
- **Owner bootstrap:** seeds only when zero users exist; production refuses
  weak/default OWNER_PASSWORD (<16 chars); audit event; remove-env instruction.
- **Financial:** idempotency-key reuse with different payload → 409 conflict;
  paper.order/paper.reset audit written in the same transaction (PG) / atomic
  step (memory); concurrent buy/sell race test.
- **CI security checks:** `npm run scan:secrets` (tracked-file secret patterns)
  and `npm run audit:security` (`npm audit --audit-level=high`) scripts added.
  NOTE: wiring them into `.github/workflows/ci.yml` needs an owner-applied
  workflow edit (integration cannot push workflows) — suggested steps in STATUS.md.

## Migration 0002 (additive only)
`packages/db/migrations/0002_security.sql`: sessions.last_seen_at +
csrf_token_hash, rate_limits table, password_reset_tokens table,
audit_log.ip + user_agent_hash, indexes. IF NOT EXISTS throughout, re-runnable,
no drops/deletes. Apply after 0001 on the target DB before/with Phase 3 load.
Compose initdb only runs on fresh volumes — existing volumes need manual apply.

## Verification
- typecheck pass; build pass; **57/57 tests pass** (29 prior + 28 new:
  hashing/rehash, enumeration, session rotation/cap/expiry/revoke/IDOR, CSRF
  matrix, headers/CORS/body-limit/strict schemas, rate-limit 429 + parallel
  counter atomicity, privilege escalation, reset reuse/expiry, idempotency
  conflict, buy/sell race, audit redaction/secret leakage, 0002 additive check).
- Secret scan: clean (42 tracked files). `npm audit` endpoint unreachable from
  the build sandbox (registry policy) — script ready for CI; result pending CI.

## Unresolved risks / follow-ups
- Workflow CI steps for audit/secret scans need owner-applied ci.yml edit.
- Argon2id deferred pending dependency review (scrypt pinned meanwhile).
- Email password-reset delivery pending owner provider/cost decision.
- Basket remains per-leg transactions with per-leg idempotency keys
  (documented semantics; partial completion possible, duplicates safe).
- Actual PostgreSQL load (Phase 3) and 0002 application await a target DB.
- Alpha Vantage key in original Muse DB: rotate/re-enter (never imported).

## CI security closure (2026-12-28)
- `scan:secrets` verified locally: clean (45 files). `audit:security` (npm audit --audit-level=high) cannot run in the Muse sandbox (registry policy blocks the audit endpoint); it runs in GitHub CI where the registry is reachable.
- Both scripts added as failing steps in the CI `build-test` job (after build, before the proprietary-runtime check). The workflow file itself must be committed by the repository owner: the Muse GitHub integration has no workflows scope (verified 403 earlier).
- Local verification: typecheck pass, 57/57 tests pass, build pass. Docker smoke runs in CI (no Docker in the Muse VM).
