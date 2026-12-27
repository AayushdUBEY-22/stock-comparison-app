# Phase 4 Plan — Security & Authentication (PLAN ONLY, not implemented)

Status: prepared 2026-12-28, awaiting explicit owner approval. No Phase 4 code,
migrations, infrastructure, or credentials have been created or changed.
Phase 3 distinction preserved: migration *code* is complete and dry-run
verified; the actual PostgreSQL data load has NOT been performed (no target DB).

## 0. Current state (grounded in code, 2026-12-28)

Already present:
- Passwords: Node `scryptSync` default params, 16-byte salt, timing-safe compare
  (`apps/api/src/crypto.ts`). No explicit cost parameters recorded in hash.
- Sessions: 32-byte random token, SHA-256 hash stored server-side, 30-day expiry,
  cookie `sca_session` HttpOnly + SameSite=Lax, Secure only when
  `NODE_ENV=production`. Logout deletes the session row. No rotation, no
  idle timeout, no per-user session listing/revocation, no login throttling
  beyond a global per-IP 300/min in-memory limiter (per-process, resets on
  restart, not shared across instances).
- Roles `owner|admin|user` with CHECK constraint; data-source settings gated to
  owner/admin. All user-owned store queries take `userId` and filter by it
  (watchlists, items, alerts, comparison, portfolio); IDOR returns 404/false.
- Zod validation on bodies, symbol regex, secure error envelope (no stack/SQL
  leakage), provider keys AES-256-GCM encrypted, masked in responses.
- Audit: `auth.register`, `auth.login`, `paper.order`, `paper.reset`,
  `settings.data-source` written to `audit_log` (Postgres only; in-memory no-op).
  No failed-login, logout, or permission-change events.
- Financial: PG transactions with row locks, idempotency UNIQUE key, outbox
  exactly-once alerts; concurrency/idempotency tests pass (29/29 suite).
- Owner bootstrap: `OWNER_EMAIL`/`OWNER_PASSWORD` env seed on first boot only.

Gaps Phase 4 must close: password-hash parameters/upgrade path, session
rotation + idle/absolute expiry + revocation, CSRF tokens, CORS policy,
security headers, body-size limits, endpoint-class rate limiting (shared
store), failed-auth audit + lockout/backoff, password reset, registration
abuse controls, dependency/secret scanning in CI, broader isolation tests.

## 1. Authentication

- Hashing: keep scrypt (zero new dependency, already deployed) but pin explicit
  parameters in the stored format `scrypt:N=32768,r=8,p=1:<salt>:<hash>`
  (~32 MiB, OWASP-acceptable), verify with recorded params, transparently
  rehash on next successful login when params are below target. Argon2id
  (m=19 MiB, t=2, p=1) is the preferred algorithm long-term but needs a native
  dependency (`argon2`/`@node-rs/argon2`) — recommend deferring until a
  dependency review; bcrypt is not recommended (72-byte truncation, no memory
  hardness). Decision point for owner at approval.
- Registration: keep open registration only if product wants multi-user;
  otherwise owner-invite flag `REGISTRATION_MODE=open|invite|closed`
  (default closed in production). Email normalized lowercase, password
  12–128 chars (raise min from 8), breach-list check deferred (no external
  call without approval), duplicate email returns generic error to avoid
  account enumeration; timing-equalized login (dummy verify when user absent).
- Sessions: absolute expiry 30 days, idle expiry 7 days (sliding `last_seen_at`,
  updated at most hourly), rotate token on login and on privilege change,
  store only SHA-256 hash (already), cap 10 active sessions/user (oldest
  revoked), `GET /auth/sessions` + `DELETE /auth/sessions/:id` +
  `POST /auth/logout-all`. Expired rows purged by worker job.
- Cookies: HttpOnly always; Secure always except explicit local-dev override
  (`COOKIE_SECURE=false` rejected when NODE_ENV=production); SameSite=Lax
  (Strict breaks top-level navigation login flows; Lax + CSRF token is the
  chosen combination); Path=/; no Domain attribute. Cookie name prefix
  `__Host-` once Secure is unconditional in production.
- Logout: delete session row (exists), clear cookie with identical attributes,
  audit `auth.logout`. Logout-all revokes every session for the user.
- Password reset: single-use token (32-byte random, SHA-256 stored, 30-min
  expiry, invalidated on use and on new request), generic response whether or
  not the email exists, all sessions revoked on reset, audit events. Delivery
  channel (email provider) is an owner decision + possible cost — plan assumes
  no provider until approved; until then owner-assisted reset via CLI script
  run by the operator, never via an unauthenticated endpoint.
- Owner bootstrap: keep env seed but harden — refuse to boot in production if
  `OWNER_PASSWORD` is a known default/weak (<16 chars), seed only when zero
  users exist (not merely when that email is absent), audit `auth.bootstrap`,
  instruct operator to remove the env vars after first boot.

## 2. Authorization & tenant isolation

- Role matrix: `user` = own data only; `admin` = user + data-source settings;
  `owner` = admin + role management + bootstrap recovery. Role changes only by
  owner, audited, sessions of the affected user revoked.
- Rule: every user-owned query MUST include `user_id = $sessionUser` in the
  same statement (no fetch-then-check in app code); mutations return 404 (not
  403) for foreign ids to avoid existence leaks. Add a store-layer lint/test
  that greps PgStore SQL for user-owned tables lacking `user_id`.
- Admin endpoints under `/api/v1/admin/*` behind `requireRole(owner|admin)`
  plus CSRF; no admin access to another user's portfolio/watchlists by default
  (support access, if ever needed, is a separate audited feature).
- Tests: cross-tenant read/write/delete for every resource type (comparison,
  watchlists+items, alerts, portfolio, orders, settings), privilege escalation
  (user→settings, user→role change, admin→owner actions), IDOR with valid
  foreign UUIDs and malformed ids.

## 3. CSRF & API security

- CSRF: synchronizer token pattern — server issues `csrf_token` (random,
  stored hashed with session or signed double-submit cookie `sca_csrf`,
  SameSite=Lax, not HttpOnly so SPA can read), required as `x-csrf-token`
  header on every state-changing cookie-authenticated request
  (POST/PUT/DELETE), constant-time compare, rotate on login. GETs exempt.
  Origin/Referer check as defense-in-depth when headers present.
- CORS: same-origin by default (web served via nginx proxy); explicit allowlist
  env `CORS_ORIGINS`, credentials only for allowlisted origins, no `*` with
  credentials. No CORS headers at all when allowlist empty.
- Validation/sanitization: keep Zod everywhere incl. query/params (audit any
  unvalidated casts), reject unknown fields (`.strict()`), output is JSON-only
  (no HTML reflection); symbol/name length caps already partly present.
- Headers (via `@fastify/helmet` or manual hook — manual preferred, no new dep):
  CSP `default-src 'self'` for API responses, `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `Strict-Transport-Security` in production, `Cache-Control: no-store` on
  authenticated responses.
- Limits: body limit 64 KiB default (Fastify `bodyLimit`), request timeout,
  max comparison/watchlist sizes already enforced; catalog/search pagination caps.
- Rate limits by class (see §4): auth login/register/reset 10/15min per IP+email,
  general API 300/min per user, expensive market-data (catalog/search/detail)
  60/min per user with provider-quota guard, orders 30/min per user.

## 4. Rate limiting architecture

| Criterion | PostgreSQL-backed | Redis-backed |
|---|---|---|
| New infra/cost | None (existing DB) | New service; paid if hosted |
| Multi-instance correctness | Yes (shared table, atomic upsert) | Yes |
| Latency | ~1 indexed upsert/request | Sub-ms |
| Failure mode | Fails with DB (acceptable: app needs DB anyway) | Extra dependency to secure/monitor |
| Cleanup | Worker deletes expired windows | Native TTL |
| Complexity | One table + function | Client, auth, persistence config |

Recommendation: **PostgreSQL-backed fixed-window counters**
(`rate_limits(key, window_start, count)`, atomic
`INSERT ... ON CONFLICT DO UPDATE ... RETURNING count`), fail-closed for auth
endpoints, fail-open-with-log for read endpoints if DB errors. In-memory store
keeps the current limiter for local dev/tests. Redis only if measured load or
multi-region needs appear — no paid infrastructure without owner approval.

## 5. Audit logging

Events: `auth.register/login/login_failed/logout/logout_all/password_reset/
bootstrap`, `role.changed`, `settings.data-source` (exists), `paper.order/
basket/reset` (exists), `alert.create/delete/trigger`, `watchlist.*` mutations
(optional, sampled), rate-limit lockouts. Fields: user_id (nullable for failed
login), event, ip, user-agent hash, metadata JSON with allowlisted keys only.
Never log passwords, tokens, session ids, CSRF tokens, API keys (raw or
masked beyond last-4 already shown to owner), or full request bodies. Add a
redaction test asserting audit metadata and app logs contain no secret-shaped
strings. Retention: 180 days, worker purge; audit rows append-only (no update
path in store API).

## 6. Financial operation security

Verify-and-keep: atomic wallet debit + holding + order in one PG transaction
with `SELECT ... FOR UPDATE` on wallet; idempotency key UNIQUE per user with
duplicate returning original result; concurrent buys cannot overdraw (tested);
ownership derived from session only (never client-supplied user_id); price
fetched server-side at execution (client price ignored); basket = one
transaction per leg with documented partial-failure semantics or all-or-nothing
(decide at implementation, test either way); every financial mutation writes
audit in the same transaction. Add tests: concurrent sell+buy race, duplicate
basket submission, order against foreign/unknown symbol, reset during open
orders, idempotency-key reuse with different payload (must 409).

## 7. Testing strategy

New tests (target +25): auth (register/login/logout, enumeration resistance,
weak password, dummy-verify timing shape), session (idle/absolute expiry,
rotation, revocation, logout-all, cap), CSRF (missing/wrong/foreign token,
GET exempt), IDOR + cross-user matrix per resource, privilege escalation,
rate limits per class (incl. PG counter atomicity under parallel hits),
concurrent financial ops (§6), audit redaction, headers/CORS/body-limit.
CI additions: `npm audit --audit-level=high` (report-only first, then gating),
secret scan of diff (gitleaks or grep patterns used in housekeeping), lockfile
integrity via existing `npm ci`. No test may require Redis or paid services.

## 8. Per-change plan

| # | Change | Files | Risk | Steps | Tests | Acceptance |
|---|---|---|---|---|---|---|
| 1 | scrypt params + rehash-on-login | crypto.ts, app.ts, store.ts | Lockout if format bug | Versioned format, dual-verify old/new | Old hash verifies; rehash upgrades | Existing users still log in |
| 2 | Session lifecycle (idle, rotation, revoke, cap) | app.ts, store.ts, schema/migration 0002, worker.ts | Session table migration | Add last_seen_at/revoked cols, backfill | Expiry/rotation/revoke suite | Stolen old token rejected after rotation |
| 3 | CSRF tokens | app.ts, web App.tsx | SPA breakage if header missing | Issue on login/me, enforce mutations | CSRF matrix | Cross-site POST without token = 403 |
| 4 | Headers/CORS/body limits | app.ts, nginx.conf | CSP breaking web assets | API-only CSP first | Header assertions | Headers present, app still loads |
| 5 | PG rate limiting | store.ts, migration 0002, app.ts | DB load, lockouts | Counter table + classes in §3 | Parallel-hit atomicity | 11th login attempt in window = 429 |
| 6 | Audit expansion + redaction | app.ts, store.ts, worker.ts | Log volume, secret leak | Event allowlist, retention purge | Redaction test | Failed logins audited, no secrets in logs |
| 7 | Password reset (CLI first; email later) | app.ts, store.ts, migration 0002, scripts | Account takeover via token | Hashed single-use tokens, revoke sessions | Token reuse/expiry tests | Reset revokes all sessions |
| 8 | Owner bootstrap hardening | index.ts | Boot failure in prod if weak pw | Zero-users check, strength gate | Bootstrap tests | Default password refused in prod |
| 9 | Isolation test matrix + SQL lint | test files | None (tests only) | Per-resource cross-tenant cases | Suite itself | Foreign-id access = 404 everywhere |
| 10 | CI audit/secret scans | ci.yml (owner-applied) | False positives blocking | Report-only → gating | CI run | High vulns/secrets fail CI |

Migration note: items 2/5/7 need migration `0002` — additive columns/tables
only, backward compatible, applied to isolated DB first; actual Phase 3 data
load remains a separate pending step and is not bundled into Phase 4.

## Approval needed
Owner approval to implement. Open decisions: (a) scrypt-pinned vs Argon2id
dependency, (b) registration mode default, (c) password-reset delivery channel
(cost), (d) basket atomicity semantics. Defaults above apply if not specified.
