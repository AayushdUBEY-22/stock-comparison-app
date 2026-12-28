# Stock Comparison App — Architecture

Complete technical architecture: what is used, how it is wired, why each
choice was made, and where the sharp edges are. Everything here describes
the code as implemented (verified against source), not aspirations.

- User-facing guide: [README.md](README.md)
- Phase reports and status: [docs/](docs/) · [docs/STATUS.md](docs/STATUS.md)
- Original audit + production design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

---

## 1. System context

One owner-controlled application, no proprietary platform runtime. The same
codebase runs in three topologies: local dev (in-memory or Compose),
Docker Compose (4 services), and Render free-tier staging (single service).

```mermaid
flowchart LR
    User([Browser<br/>owner / users])
    subgraph Host["Host (Render staging / Docker / VPS)"]
        Web["Web UI<br/>React SPA"]
        API["API<br/>Fastify /api/v1"]
        Worker["Outbox worker<br/>(separate process or in-process)"]
        DB[("PostgreSQL<br/>users, portfolios,<br/>alerts, outbox, audit")]
    end
    Yahoo["Yahoo Finance<br/>public endpoints<br/>(no key, unofficial)"]
    Finnhub["Finnhub API<br/>(optional key, US prices)"]
    AV["Alpha Vantage API<br/>(optional key, prices)"]

    User -->|HTTPS, session + CSRF cookies| Web
    Web -->|same-origin /api/v1 JSON| API
    API -->|SQL, user_id-scoped| DB
    Worker -->|claim SKIP LOCKED| DB
    API -->|history, search, scores| Yahoo
    API -->|price override + fallback quote| Finnhub
    API -->|price override + fallback quote| AV
```

Design invariants that hold across every topology:

1. **Server-side authorisation on every route.** The SPA hides things for
   UX; the API re-checks session, CSRF, role and ownership on each request.
2. **Tenant isolation by `user_id`.** Every user-owned query is scoped;
   cross-user access returns 404, not 403 (no existence oracle).
3. **Prices are never invented.** Provider failure ⇒ error/unavailable with
   source + timestamp labelling, never a fabricated number.
4. **Financial mutations are atomic and idempotent.** Paper orders and
   alert triggers commit wallet/holding/order/audit (or state/outbox) in one
   transaction, deduped by idempotency keys.
5. **Secrets never leave the server.** Passwords are scrypt-hashed, session
   and reset tokens are SHA-256-hashed at rest, provider keys are
   AES-256-GCM-encrypted and write-only, audit metadata is allowlisted.

---

## 2. Monorepo layout

npm workspaces, TypeScript everywhere, Node ≥ 24. No build orchestrator —
root scripts sequence the workspace builds (domain → db → api → web).

```
stock-comparison-app/
├── apps/
│   ├── web/                  @sca/web — React 19 + Vite SPA
│   │   └── src/App.tsx       entire UI (6 tabs, watchlists, alerts, settings)
│   └── api/                  @sca/api — Fastify REST API + worker + CLIs
│       └── src/
│           ├── app.ts        routes, auth/CSRF/rate-limit hooks, static UI
│           ├── store.ts      Store interface: InMemoryStore + PgStore
│           ├── market.ts     catalog (167), Yahoo/Finnhub/Alpha Vantage
│           ├── crypto.ts     scrypt, tokens, AES-256-GCM
│           ├── worker.ts     alert evaluation + outbox processing
│           ├── index.ts      boot: migrations, owner seed, listen, worker
│           ├── migrate-cli.ts        Phase 3 data migration / --verify
│           └── reset-password-cli.ts operator password reset
├── packages/
│   ├── domain/               @sca/domain — pure logic, zero I/O, zero deps
│   │   └── src/index.ts      scoring, indicators, paper maths, coach, SIP
│   └── db/                   @sca/db — schema + migration tooling
│       ├── migrations/       0001_init.sql, 0002_security.sql (source of truth)
│       └── src/
│           ├── schema.ts     Drizzle mirror of the SQL schema
│           └── migrate-export.ts  export transform, load, verify
├── infra/nginx.conf          web container: static UI + /api proxy + headers
├── scripts/scan-secrets.mjs  CI secret scan
├── Dockerfile                multi-stage Node 24 Alpine image
├── docker-compose.yml        postgres + api + worker + web(nginx)
├── render.yaml               Render Blueprint (staging, single-service)
└── .github/workflows/ci.yml  build-test + docker-smoke
```

Dependency direction is strictly inward:

```mermaid
flowchart TD
    Web["apps/web<br/>React SPA"] -->|HTTP JSON only| API["apps/api<br/>Fastify"]
    API --> Domain["packages/domain<br/>pure functions"]
    API --> DBPkg["packages/db<br/>schema + migration logic"]
    DBPkg -.->|SQL files applied<br/>by initdb / boot flag| PG[("PostgreSQL")]
    API -->|pg driver, hand-written SQL| PG
```

Notes:

- `@sca/domain` has **no runtime dependencies and no I/O** — every function
  is deterministic over its inputs, which is why scoring/indicators/paper
  maths are trivially unit-testable.
- `@sca/db` depends only on `drizzle-orm` for the typed schema mirror; the
  API talks to Postgres with the `pg` driver and hand-written,
  parameterised SQL in `store.ts`. The SQL migration files are the source
  of truth; `schema.ts` mirrors them.
- The web app is a single `App.tsx` (~460 lines) with plain `useState` /
  `useEffect` and a tiny `api()` fetch wrapper — no router, no state
  library, no chart library (inline SVG sparkline). Deliberate: the UI is a
  thin shell over the API, and every workflow is server-enforced.

### Runtime dependencies (complete list)

| Package | Where | Why |
|---|---|---|
| `fastify` + `@fastify/cookie` | api | HTTP server, cookie parsing |
| `zod` v4 | api | Request validation (strict objects) |
| `pg` | api | PostgreSQL driver |
| `drizzle-orm` | db | Typed schema mirror |
| `react`, `react-dom` v19 | web | UI |
| `typescript`, `vite`, `vitest`, `tsx` | dev | Build / dev server / tests |

---

## 3. Request lifecycle

Every API request passes the same gauntlet in `apps/api/src/app.ts`:

```mermaid
sequenceDiagram
    participant B as Browser (SPA)
    participant F as Fastify (app.ts)
    participant S as Store (Pg / Memory)
    participant M as Market providers

    B->>F: GET/POST /api/v1/... (session cookie, x-csrf-token on writes)
    F->>F: onRequest hook: security headers, CSP, CORS allowlist
    F->>S: getSession(sha256(token)) + getUserBySession
    alt no valid session
        F-->>B: 401 {error:{code:"unauthorized"}}
    end
    F->>F: CSRF check on non-GET (origin + synchronizer token, timing-safe)
    F->>S: rateLimitHit(class:userId) — orders 30/min, market 60/min, api 300/min
    alt over limit
        F-->>B: 429 + Retry-After
    end
    F->>F: zod strict-body validation (400 on failure)
    F->>M: getQuote(...) when pricing is needed (60s cache)
    F->>S: user_id-scoped read/write (transaction where financial)
    F-->>B: JSON (quotes labelled source/asOf/marketState, simulated flags)
```

Cross-cutting behaviour:

- **Error envelope** everywhere: `{ "error": { "code", "message" } }`.
  Zod failures → 400 `validation`; idempotency payload conflicts → 409;
  body > 64 KiB → 413; known domain errors (insufficient funds/holdings,
  limits, provider HTTP) → 400 with message; everything else → 500
  `internal` with no detail leaked.
- **Body limit** 64 KiB on the Fastify instance.
- **Logging**: Fastify/pino structured logs (`LOG_LEVEL`, default `info`).
  Audit events go to the `audit_log` table through an allowlist sanitizer
  (section 10), never raw request bodies.
- **Health**: `GET /healthz` → `{ok:true, store:"postgres"|"memory"}`
  (liveness); `GET /readyz` probes the store with a zero-UUID comparison
  query (readiness; the UUID matters — `comparison_items.user_id` is a
  `uuid` column, and probing with a non-UUID string was a real CI-caught
  bug, see `docs/HOUSEKEEPING.md`).

### API surface (`/api/v1`)

| Area | Endpoints |
|---|---|
| Health | `GET /healthz`, `GET /readyz` (outside `/api/v1`) |
| Auth | `POST auth/register`, `POST auth/login`, `POST auth/logout`, `POST auth/logout-all`, `GET auth/sessions`, `DELETE auth/sessions/:id`, `GET auth/me`, `POST auth/password-reset/request`, `POST auth/password-reset/redeem` |
| Admin | `PUT admin/users/:id/role` (owner only) |
| Market | `GET catalog?market=IN\|INTL`, `GET search?q=`, `GET stocks/:symbol/detail?range=1mo\|3mo\|6mo\|1y` |
| Comparison | `GET comparison`, `POST comparison`, `DELETE comparison/:symbol` (max 10) |
| Watchlists | `GET/POST watchlists`, `PUT/DELETE watchlists/:id`, `POST watchlists/:id/items`, `DELETE watchlists/:id/items/:symbol` (max 10 lists) |
| Portfolio | `GET portfolio`, `POST portfolio/orders`, `POST portfolio/basket`, `POST portfolio/reset` |
| Alerts | `GET/POST alerts`, `DELETE alerts/:id` |
| Coach | `GET coach`, `POST simulate/sip` |
| Settings | `GET/PUT settings/data-source` (owner/admin only) |

Adding a stock to comparison/watchlist first **prices it** (`getQuote`)
before persisting — a symbol the providers cannot price is rejected, so the
database can never accumulate fake tickers.

---

## 4. Authentication, sessions, CSRF

Implemented in `crypto.ts` + `app.ts` + `store.ts` (Phase 4 hardening;
plan in `docs/PHASE4_PLAN.md`, report in `docs/PHASE4_REPORT.md`).

### Passwords
- **scrypt** with pinned parameters `N=32768, r=8, p=1`, 64-byte key,
  16-byte random salt, stored self-describing:
  `scrypt:N=32768,r=8,p=1:<saltHex>:<hashHex>`.
- Legacy hashes (Node defaults `N=16384`, unlabelled format) still verify
  and are **transparently rehashed on login** (`passwordNeedsRehash`).
- Verification is `timingSafeEqual`; unknown accounts run a **dummy verify**
  so login timing does not enumerate registered emails. Duplicate
  registration and bad login return generic errors for the same reason.
- Policy: 12–128 chars (zod). Owner bootstrap additionally requires ≥16
  chars and rejects a small known-default denylist in production.
- Argon2id was evaluated and deferred pending dependency review; bcrypt was
  rejected (72-byte truncation, weaker memory hardness). scrypt is in
  Node's standard library — zero native dependencies.

### Sessions
- Opaque 32-byte random tokens (`base64url`); only the **SHA-256 hash** is
  stored (`sessions.token_hash`), so a DB leak yields no usable sessions.
- **Absolute expiry 30 days**, **idle expiry 7 days** (`last_seen_at`,
  touched at most hourly to avoid write amplification).
- **Rotation on login/register**: any presented pre-login session is
  revoked before the new one is issued.
- **Cap of 10 active sessions per user**; oldest are revoked on overflow.
- Users can list sessions, revoke one, or logout-all. Role changes and
  password resets revoke all sessions of the affected account.
- Cookie: `__Host-sca_session` in production (`sca_session` in dev),
  `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` in production (or
  `COOKIE_SECURE=true`). The `__Host-` prefix pins it to the exact host
  with no `Domain` attribute.

### CSRF
Synchronizer-token pattern bound to the session:

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    B->>A: POST /auth/login
    A-->>B: Set-Cookie __Host-sca_session (HttpOnly)<br/>Set-Cookie sca_csrf (readable by JS)<br/>DB stores sha256 of both
    B->>A: POST /portfolio/orders<br/>Cookie + header x-csrf-token: <csrf>
    A->>A: sha256(presented) == session.csrf_token_hash ?<br/>(timing-safe compare) + Origin allowlist check
    A-->>B: 200, or 403 {code:"csrf"}
```

The SPA reads the `sca_csrf` cookie and echoes it as `x-csrf-token` on
every non-GET request. `SameSite=Lax` is defence-in-depth, not the primary
control. GET/HEAD/OPTIONS are exempt (they must stay side-effect free —
alert evaluation on `GET /alerts` is the one deliberate, idempotent
exception).

### Registration, bootstrap, password reset
- `REGISTRATION_MODE`: `open` | `invite` | `closed`; default **closed in
  production**, open in dev. New self-registered users get role `user`.
- **Owner bootstrap**: `OWNER_EMAIL`/`OWNER_PASSWORD` seed an `owner`
  account **only when zero users exist**; delete the env vars after first
  login. Weak production passwords refuse boot (fail loud, not silent).
- **Password reset is CLI-assisted** (no email provider chosen yet — a cost
  decision): the operator runs `reset-password-cli.js issue <email>` with
  shell + `DATABASE_URL` access, hands the single-use token (30 min,
  SHA-256-hashed at rest) to the owner over a trusted channel, and it is
  redeemed via CLI or `POST auth/password-reset/redeem`. Redemption is one
  transaction: consume token → set password → revoke all sessions →
  invalidate other tokens. The HTTP request endpoint always returns the
  same generic message.

### Authorization and tenant isolation
Roles: `owner` > `admin` > `user`.

| Capability | user | admin | owner |
|---|---|---|---|
| Own comparison/watchlists/portfolio/alerts/coach | ✅ | ✅ | ✅ |
| Data-source settings (provider keys) | ❌ 403 | ✅ | ✅ |
| Change another user's role | ❌ | ❌ | ✅ (not own role; sessions revoked; audited) |

Isolation is enforced in the store layer, not the routes: every
user-owned query carries `WHERE user_id = $1` (Postgres) or is keyed by
user id (in-memory). Watchlist item insert uses
`INSERT ... SELECT ... WHERE watchlists.user_id = $1`, so you cannot add
to a list you do not own even by guessing its UUID. Missing **or**
foreign-owned resources both return **404**. Automated tests cover IDOR,
cross-user reads/writes, and privilege escalation (section 13).

---

## 5. Market data providers

All provider logic lives in `apps/api/src/market.ts`. The catalog is a
static, curated list of **167 symbols (90 IN / 77 INTL)** in six packs
(India majors, India finance & ETFs, India extended, International majors,
International tech & growth, International extended). Market/currency are
derived from the symbol suffix (`.NS`/`.BO`/`^NSE*`/`^BSE*` → IN/INR,
otherwise INTL/USD) in `@sca/domain`.

```mermaid
flowchart TD
    Req["getQuote(symbol, keys, range)"] --> Cache{"60s in-memory<br/>cache hit?"}
    Cache -->|yes| Base["Cached Yahoo quote"]
    Cache -->|no| Yahoo["Yahoo chart API<br/>query1.finance.yahoo.com/v8/finance/chart<br/>daily bars, meta, 52w high/low"]
    Yahoo -->|error / no price| Fallback{"Key configured<br/>and mode != yahoo?"}
    Fallback -->|no| Fail["Throw — caller shows<br/>unavailable, never fake"]
    Fallback -->|Finnhub key + INTL| FHQuote["Finnhub /quote (+ /stock/candle<br/>if plan allows; else price-only,<br/>historyUnavailable)"]
    Fallback -->|Alpha Vantage key| AVQuote["Alpha Vantage TIME_SERIES_DAILY<br/>compact, .NS -> .BSE listing"]
    FHQuote -->|success| OutFB["Fallback quote, source: Finnhub<br/>(cached 60s)"]
    AVQuote -->|success| OutFB2["Fallback quote, source: Alpha Vantage<br/>(cached 15 min, quota)"]
    FHQuote -->|failure| AVQuote
    AVQuote -->|failure| Fail
    Yahoo --> Base2["Base quote: price, change%,<br/>closes, bars, momentum score"]
    Base --> Mode{"mode != yahoo<br/>and key configured?"}
    Base2 --> Mode
    Mode -->|Finnhub key + INTL| FH["Finnhub /quote<br/>X-Finnhub-Token header"]
    Mode -->|Alpha Vantage key| AV["Alpha Vantage GLOBAL_QUOTE<br/>apikey query param"]
    Mode -->|no| Out["Return base quote<br/>source: Yahoo Finance (public feed)"]
    FH -->|success| Override["Same quote, price replaced,<br/>source: Finnhub, asOf: now, live"]
    FH -->|failure| Out
    AV -->|success| Override2["Same quote, price replaced,<br/>source: Alpha Vantage, asOf: now, live"]
    AV -->|failure| Out
```

Key facts, stated plainly:

- **Yahoo is always the base.** History (daily OHLCV bars), 52-week range,
  search, and therefore charts and trend scores come from Yahoo's
  unofficial public endpoints (`/v8/finance/chart`, `/v1/finance/search`),
  fetched with a browser-like User-Agent and a 15 s timeout.
- **Finnhub / Alpha Vantage override the current price** when a key is
  configured (per-user encrypted settings first, env vars as fallback) and
  mode is not `yahoo`. Finnhub is applied to international symbols only;
  Alpha Vantage to any symbol. Provider failure silently falls back to the
  Yahoo price.
- **Key-provider fallback when Yahoo fails.** If the Yahoo base fetch
  throws (the observed Render case: datacenter-IP blocking blanked every
  price) and a key is configured, the key provider serves the whole quote:
  Finnhub `/quote` first for international symbols, then Alpha Vantage
  `TIME_SERIES_DAILY` (compact, ~100 sessions) for any symbol. Finnhub
  candle history is premium on free plans, so a candle failure degrades to
  a price-only quote with `historyUnavailable: true`, empty closes/bars and
  `score: null` — labelled in the UI, never faked. Alpha Vantage has no
  `.NS` symbols, so Indian symbols resolve to the `.BSE` listing and are
  labelled "Alpha Vantage (BSE listing)"; indices (`^…`) are unsupported
  there and fail honestly. Fallback quotes are cached per provider
  (Finnhub 60 s, Alpha Vantage 15 min to protect the ~25 calls/day free
  quota). With no key, or mode `yahoo`, a Yahoo failure still throws and
  the caller shows unavailable. Search remains Yahoo-only. Yahoo remains
  the app's biggest external dependency risk (section 16).
- **Caching**: per-process `Map`, key `symbol:range`, 60 s TTL. No shared
  cache; each API instance caches independently.
- **Labelling**: every quote carries `source`, `asOf` (ISO timestamp) and
  `marketState` derived from quote age (<20 min live, <24 h delayed, else
  closed), plus `simulated: false`. The UI renders source + time + state
  on every row.
- **Search** uses Yahoo search (equities/ETFs/indices, max 10 results),
  then prices each result; unpriceable results are dropped. Results are
  grouped Indian vs International in the API response.
- **Catalog endpoint** prices all 167 entries (1-month range) with
  `Promise.allSettled`; failures are counted as `unavailable`, and
  gainers/losers movers (top/bottom 5 per market) are computed from what
  priced successfully.

---

## 6. Scoring and indicators (`@sca/domain`)

Pure functions over daily close arrays; no I/O, no dependencies.

### Momentum score (0–100)

```
score = round( 0.38·returns + 0.27·trend + 0.13·rsi
             + 0.10·volatility + 0.12·week52 )

returns    = clamp(50 + 1.2·r5 + 1.0·r21 + 0.45·r63, 0, 100)
             rN = % return over N sessions (5 / 21 / 63)
trend      = clamp(50 ± 18 (price vs SMA20) ± 18 (price vs SMA50)
                   ± 14 (SMA20 vs SMA50), 0, 100)
rsi        = clamp(RSI14, 0, 100)            (50 if insufficient history)
volatility = clamp(100 − max(0, vol − 18)·1.6, 5, 100)
             vol = annualised % from 21 log returns (×√252)
week52     = position of price in [52w low, 52w high] as % (50 if unknown)
```

Labels: ≥72 Strong uptrend, ≥58 Uptrend, ≥43 Neutral, ≥29 Downtrend,
else Strong downtrend. The breakdown (per-component scores), reasons and
cautions are returned with every quote; score is `null` with fewer than
10 closes. The comparison verdict is the max score across the user's
comparison set (both markets combined).

### Indicators (stock detail)

| Indicator | Implementation |
|---|---|
| SMA 20 / 50 | Mean of last N closes |
| EMA 20 | Seeded with SMA of first period, k = 2/(N+1) |
| RSI 14 | Simple average gain/loss over last 14 deltas (not Wilder smoothing); 100 when no losses |
| MACD | EMA12 − EMA26 series, signal = EMA9 of MACD, histogram = difference; needs ≥35 closes |
| Bollinger | SMA20 ± 2σ (population σ of last 20) |

### Trend Coach and SIP

- `coachNudges`: concentration >30% of paper portfolio value, RSI >70,
  averaging-down warning (score <35 and P&L < −8%), and portfolio vs
  benchmark alpha. The API benchmarks against NIFTY 50 (`^NSEI`) over
  21 sessions and also reports S&P 500 (`^GSPC`) 1-month return.
  Portfolio return is holdings P&L over invested cost (not time-weighted).
- `sipProjection`: standard annuity-due future value,
  `FV = P · ((1+i)^n − 1)/i · (1+i)`, with the assumed return echoed in
  the response as an explicit assumption string.

---

## 7. Paper trading: atomicity and idempotency

Virtual wallets: **INR ₹10,00,000** and **USD $100,000**, seeded per user.
Currency is derived from the symbol; indices (`^…`) are rejected. Orders
are whole shares, quantity 1–100,000, priced at the current quote at order
time (source/asOf returned with the order).

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant DB as PostgreSQL

    C->>A: POST /portfolio/orders {symbol, side, qty, idempotencyKey}
    A->>A: price via getQuote (never client-supplied)
    A->>DB: BEGIN
    A->>DB: SELECT existing order WHERE user_id AND idempotency_key
    alt duplicate key, same payload
        A->>DB: COMMIT
        A-->>C: 200 {order, duplicate:true}
    else duplicate key, different payload
        A->>DB: ROLLBACK
        A-->>C: 409 idempotency_conflict
    end
    A->>DB: SELECT wallet ... FOR UPDATE
    A->>DB: SELECT holding ... FOR UPDATE
    A->>A: check funds/holdings; applyBuy/applySell (domain maths)
    A->>DB: UPDATE wallet cash; UPSERT/DELETE holding
    A->>DB: INSERT paper_orders; INSERT audit_log 'paper.order'
    A->>DB: COMMIT
    A-->>C: 200 {simulated:true, order, duplicate:false}
```

Guarantees:

- **Atomic**: wallet debit/credit, holding update (weighted average price
  on buy; realised P&L computed on sell), order row and audit row commit
  together or not at all. `CHECK (cash >= 0)` in the schema is a second
  line of defence.
- **Race-safe**: `SELECT … FOR UPDATE` on wallet + holding rows serialises
  concurrent orders per user/currency. Verified by test: 20 concurrent
  $10k buys against a $100k wallet → exactly 10 succeed, cash ends at 0.
- **Idempotent**: `UNIQUE (user_id, idempotency_key)` plus the
  check-then-insert inside the transaction. Same key + same payload
  returns the original order; same key + different payload is a 409.
- **In-memory store** mirrors the same semantics with a promise-chain
  mutex, so tests exercise identical behaviour without a database.
- **Basket buy** (`POST /portfolio/basket`): equal-weight split of an
  amount across the user's comparison symbols in one market, whole shares
  only (`basketPlan` in domain), one order per leg with idempotency key
  `<basketKey>:<symbol>`. Legs are individual transactions — a mid-basket
  failure leaves earlier legs committed (documented, accepted semantics).
- **Reset** deletes holdings/orders and restores starting cash in one
  transaction, audited as `paper.reset`.

---

## 8. Alerts and the transactional outbox

GTT-style alerts (`above`/`below` target, optional paper order) use the
transactional outbox pattern so a trigger can never be lost or executed
twice:

```mermaid
flowchart LR
    Eval["evaluateAlerts<br/>(Alerts tab load / refresh)"] -->|price crosses target| Trig["store.triggerAlert<br/>ONE transaction:<br/>alert active→triggered<br/>+ INSERT outbox_events"]
    Trig --> Outbox[("outbox_events<br/>pending")]
    Worker["Worker tick<br/>(30s; separate process<br/>or in-process)"] -->|claim ≤20<br/>FOR UPDATE SKIP LOCKED| Outbox
    Worker -->|paper order<br/>idempotencyKey alert:&lt;id&gt;| Orders["placeOrder<br/>(atomic, deduped)"]
    Worker -->|success| Done["status=done"]
    Worker -->|failure| Retry["attempts+1<br/>backoff min(60s, 2^attempts)<br/>dead after 5"]
    Retry --> Outbox
```

- Triggering is a guarded update (`WHERE status='active'`), so concurrent
  evaluations cannot double-trigger.
- The worker claims due events with `FOR UPDATE SKIP LOCKED` (multiple
  workers are safe), executes the optional paper order with idempotency
  key `alert:<alertId>` — reprocessing the same event is a no-op — writes
  an `alert.triggered.processed` audit event, and marks the event done.
- Failures retry with exponential backoff capped at 60 s and dead-letter
  (`status='dead'`) after 5 attempts.
- Alert *evaluation* happens on `GET /alerts` (per user, priced live) —
  there is no market-data streaming. On free-tier staging the in-process
  worker pauses while the service sleeps; pending events catch up on wake.
  This is "periodic", not real-time GTT, and is labelled as such in the UI.

---

## 9. Rate limiting (PostgreSQL, no Redis)

Fixed-window counters in Postgres, chosen over Redis after explicit
evaluation (Phase 4 plan): at this scale a second stateful service adds
cost and failure modes for no benefit; the database is already required,
already backed up with the rest of the state, and an atomic upsert is
exactly as correct as a Redis `INCR` for fixed windows.

```sql
INSERT INTO rate_limits(key, window_start, count)
VALUES ($1, to_timestamp(floor(epoch(now)/$2)*$2), 1)
ON CONFLICT (key, window_start)
DO UPDATE SET count = rate_limits.count + 1
RETURNING count, retry_after_seconds;
```

| Class | Limit | Subject | On limiter error |
|---|---|---|---|
| `auth` (login/register/reset) | 10 / 15 min | IP + email (reset redeem: IP) | **Fail closed** → 503 |
| `market` (catalog/search/detail/comparison/coach GETs) | 60 / min | user id | Fail open + warn log |
| `orders` (paper orders + basket) | 30 / min | user id | Fail open + warn log |
| `api` (everything else authenticated) | 300 / min | user id | Fail open + warn log |

Over-limit responses are `429 {code:"rate_limited"}` with `Retry-After`.
The in-memory store implements the same fixed-window semantics for
dev/tests. Old windows are purged by worker maintenance (>1 day).
Trade-off accepted: fixed windows allow a 2× burst across a window
boundary; acceptable for abuse control, not billing.

---

## 10. Audit logging

`audit_log` rows: `user_id` (nullable, `ON DELETE SET NULL`), `action`,
allowlisted `detail` JSONB, `ip`, `user_agent_hash` (first 16 hex of
SHA-256 — correlatable, not identifying), `created_at`. Retention 180
days, purged by worker maintenance.

Events written: `auth.register`, `auth.login`, `auth.login_failed`,
`auth.logout`, `auth.logout_all`, `auth.bootstrap`,
`auth.password_reset.issued`, `auth.password_reset`, `role.changed`,
`settings.data-source`, `alert.create`, `alert.delete`,
`alert.triggered.processed`, `paper.order`, `paper.basket`, `paper.reset`.

**Secret safety is structural, not conventional:** `sanitizeAuditDetail`
keeps only an allowlist of keys (`symbol, side, duplicate, mode, market,
quantity, currency, count, reason, role, fromRole, toRole, alertId, ip,
userAgentHash, class`), drops string values matching
`password|token|secret|api-key`, and truncates strings to 200 chars.
Passwords, session/reset tokens and provider keys therefore *cannot* reach
the audit table even if a future caller passes them. Financial audit rows
(`paper.order`, `paper.reset`) are inserted **inside the same transaction**
as the money movement. A redaction test asserts secrets never appear.

---

## 11. Database schema

PostgreSQL 16. Money is `NUMERIC(18,4)` (never float), enums are `CHECK`
constraints, every user-owned table has `user_id` FK with `ON DELETE
CASCADE`, UUID primary keys via `pgcrypto`. Migrations are additive and
idempotent (`IF NOT EXISTS` throughout) so they can run via Compose
initdb, `psql`, or the boot flag repeatedly.

```mermaid
erDiagram
    users ||--o{ sessions : has
    users ||--o{ password_reset_tokens : has
    users ||--o{ comparison_items : has
    users ||--o{ watchlists : has
    watchlists ||--o{ watchlist_items : contains
    users ||--o{ paper_wallets : has
    users ||--o{ paper_holdings : has
    users ||--o{ paper_orders : has
    users ||--o{ price_alerts : has
    users ||--o{ outbox_events : has
    users ||--|| provider_settings : has
    users ||--o{ audit_log : "actor (SET NULL)"
```

| Table | Migration | Purpose / key constraints |
|---|---|---|
| `users` | 0001 | email UNIQUE, scrypt `password_hash`, role CHECK owner/admin/user |
| `sessions` | 0001 + 0002 | `token_hash` UNIQUE, `expires_at`, + `last_seen_at`, `csrf_token_hash` |
| `comparison_items` | 0001 | UNIQUE(user_id, symbol) |
| `watchlists` / `watchlist_items` | 0001 | items UNIQUE(watchlist_id, symbol), item carries user_id too |
| `snapshots` | 0001 | quote snapshot store (symbol, price, source, history JSONB) — schema present, not currently written by the API |
| `paper_wallets` | 0001 | UNIQUE(user_id, currency), `cash >= 0` CHECK |
| `paper_holdings` | 0001 | UNIQUE(user_id, symbol), quantity > 0, avg_price > 0 |
| `paper_orders` | 0001 | UNIQUE(user_id, idempotency_key) — the idempotency guarantee |
| `price_alerts` | 0001 | condition/status CHECKs, optional paper order qty/side |
| `outbox_events` | 0001 | status pending/processing/done/dead, attempts, next_attempt_at, locked_at |
| `provider_settings` | 0001 | PK user_id, mode CHECK, encrypted key columns |
| `audit_log` | 0001 + 0002 | action, detail JSONB, + ip, user_agent_hash |
| `rate_limits` | 0002 | PK (key, window_start) fixed-window counters |
| `password_reset_tokens` | 0002 | `token_hash` UNIQUE, expires_at, used_at (single-use) |

Migration `0002_security.sql` is additive-only (Phase 4): session
lifecycle columns, rate-limit and reset-token tables, audit enrichment.
No destructive migration has ever been shipped; the policy is
expand/contract with rollback by redeploying the previous image.

The `Store` interface (`store.ts`) has two implementations with identical
semantics: `PgStore` (production) and `InMemoryStore` (dev/tests, mutex
instead of transactions). `createStore()` picks Postgres iff
`DATABASE_URL` is set.

### Data migration tooling (Phase 3/5)

`packages/db/src/migrate-export.ts` + `apps/api/src/migrate-cli.ts` move
data from the original app's export JSON into Postgres:
`transformExport` (pure validation/normalisation: symbol format, INR/USD
only, money to 4-dp strings, dedupe, comparison cap, anomaly report) →
`loadTargetRows` (parameterised idempotent upserts in one transaction;
provider keys are **never** imported, only flagged needs-reentry) →
`verifyMigration` + `migrate-cli --verify` (read-only parity check of
symbols, watchlists, wallet cash to 4 dp, holdings, order idempotency
keys, alerts; selects only `IS NOT NULL` booleans for keys, never values).
Dry-run verified against the real export; the actual load into staging is
still pending (see status).

---

## 12. Security model (summary)

| Layer | Controls |
|---|---|
| Transport | HTTPS at the host; HSTS in production (`max-age=31536000; includeSubDomains`) |
| Headers | `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP (`default-src 'self'`, `frame-ancestors 'none'`; web UI additionally allows inline styles for React), `Cache-Control: no-store` on `/api/` |
| CORS | Exact-origin allowlist via `CORS_ORIGINS`; empty = same-origin only (no CORS headers emitted); credentials only for allowlisted origins |
| AuthN | scrypt (pinned params, rehash-on-login), dummy verify, generic errors, hashed opaque session tokens, rotation, idle+absolute expiry, session cap, revocation |
| AuthZ | RBAC owner/admin/user checked server-side; `user_id` scoping on every query; 404 for foreign resources |
| CSRF | Session-bound synchronizer token (hashed at rest, timing-safe compare) + Origin check; SameSite=Lax defence-in-depth |
| Input | zod strict schemas on every body/query/param; symbol regex; 64 KiB body limit; parameterised SQL only |
| Secrets at rest | Provider keys AES-256-GCM (`v1:iv:tag:ciphertext`, random 12-byte IV) under `ENCRYPTION_KEY`; write-only API, masked last-4 readback |
| Abuse | Postgres rate limits by class (auth fail-closed); registration closed by default in prod |
| Audit | Allowlisted metadata, secret-pattern drop, 180-day retention |
| Supply chain | `npm ci` from committed lockfile; CI secret scan + `npm audit --audit-level=high` as failing steps; no proprietary runtime (grep-enforced) |

Known residual items: Alpha Vantage requires its key as a query parameter
(provider-mandated; possible log/proxy exposure), Argon2id deferred, no
email-based reset yet, no MFA. See section 15.

---

## 13. Testing strategy

**74 tests** (Vitest), all runnable without network or a database — the
in-memory store mirrors Postgres semantics, and migration SQL is verified
structurally. CI additionally smoke-tests the real Compose stack.

| File | Tests | Covers |
|---|---|---|
| `packages/domain/test/domain.test.ts` | 7 | Indicators, momentum score, paper maths, coach, SIP |
| `apps/api/test/api.test.ts` | 9 | Auth + tenant isolation, concurrent orders (20×$10k → 10 succeed), idempotency, outbox exactly-once, health |
| `apps/api/test/security.test.ts` | 27 | Hashing/rehash, session expiry/rotation/cap, CSRF/headers/CORS/limits, rate limiting, IDOR/privilege escalation, reset tokens, financial security, audit redaction |
| `apps/api/test/parity.test.ts` | 5 | Catalog 90/77/167 + segregation, all documented endpoints exist + 401 unauthenticated, comparison limit, watchlist rename IDOR |
| `apps/api/test/staging.test.ts` | 7 | Single-service static serving, SPA fallback, traversal guard, JSON API 404s, flags off by default |
| `packages/db/test/migrate.test.ts` | 8 | Export transform, anomalies, idempotent load (fake executor), rollback |
| `packages/db/test/migration.test.ts` | 6 | Migration SQL integrity (tables, constraints, additive-only) |
| `packages/db/test/verify.test.ts` | 5 | Migration parity verification incl. key-reentry handling |

Plus CI-only checks: secret scan, dependency audit, proprietary-runtime
grep, and the Compose docker-smoke (real Postgres, migrations via initdb,
`/healthz` + `/readyz` + web serving). What is **not** covered: live
provider calls (mocked/absent by design), browser E2E, load testing, and
Postgres-backed store behaviour beyond the smoke test and SQL-structure
tests — the staging deployment is the current integration proof.

---

## 14. CI/CD and deployment topologies

```mermaid
flowchart LR
    Push["git push main"] --> CI["GitHub Actions CI"]
    CI --> BT["build-test<br/>npm ci → typecheck → test → build<br/>secret scan → npm audit<br/>proprietary-runtime grep"]
    BT --> DS["docker-smoke<br/>compose up (isolated DB)<br/>/healthz /readyz web"]
    DS -->|green| Render["Render autoDeploy<br/>(staging Blueprint)"]
    Render --> Live["stock-comparison-app-staging<br/>.onrender.com"]
```

CI: Node 24, `actions/checkout@v7` + `actions/setup-node@v7`,
`permissions: contents: read`, per-ref concurrency with cancel-in-progress,
15/20-minute job timeouts, disposable credentials and a per-run Compose
project torn down with volumes. The workflow file itself can only be
committed by the repo owner (the automation integration has no workflows
scope) — a process constraint, documented in `docs/STATUS.md`.

### Topology A — Docker Compose (local / VPS / production-shaped)

```
┌────────────┐   ┌──────────────────┐   ┌──────────────────┐
│ web        │   │ api              │   │ worker           │
│ nginx      │──▶│ Fastify :8080    │   │ outbox + purge   │
│ SPA + /api │   │                  │   │ every 30s        │
│ proxy      │   └────────┬─────────┘   └────────┬─────────┘
└────────────┘            │                      │
                          ▼                      ▼
                   ┌─────────────────────────────────┐
                   │ postgres:16-alpine              │
                   │ migrations via initdb (1st boot)│
                   │ volume: pgdata                  │
                   └─────────────────────────────────┘
```

### Topology B — Render free staging (single-service)

Render's free tier has no background worker and cross-origin cookies would
break `SameSite=Lax`, so one Docker web service does everything, gated by
opt-in flags (all default off; Compose behaviour unchanged):

| Flag | Effect |
|---|---|
| `SERVE_STATIC_WEB=1` | API serves `apps/web/dist` same-origin with SPA fallback, immutable caching for hashed assets, path-traversal guard, JSON 404s under `/api/` |
| `RUN_MIGRATIONS_ON_BOOT=1` | Applies idempotent `packages/db/migrations/*.sql` on boot (no initdb on Render) |
| `RUN_WORKER_IN_PROCESS=1` | Outbox processing + security purge inside the API process (30 s tick) |

The image is a multi-stage `node:24-alpine` build: install → build all
workspaces → prune dev deps → copy dist outputs + migrations; healthcheck
hits `/healthz` on `$PORT`. Free-tier caveats: 0.1 CPU / 512 MB, sleeps
after 15 min idle (~1 min wake, worker pauses), 750 instance-hours/month;
free Postgres 1 GB, no backups, **expires 30 days after creation**
(+14-day grace). Staging data is disposable by design.

Boot sequence (`index.ts`): create store → build app → apply migrations
(if flagged) → seed owner iff zero users (refusing weak prod passwords) →
listen on `PORT` (Render injects 10000) → start in-process worker (if
flagged).

---

## 15. Key design decisions and why

| Decision | Why | Alternative rejected |
|---|---|---|
| Node 24 + TypeScript everywhere | One language, owner can clone/deploy anywhere, strong typing across API/domain | Python/Go split — more moving parts for a personal-scale app |
| Fastify over Express | Schema-friendly, fast, first-class hooks for the auth/CSRF/rate-limit gauntlet, pino logging built in | Express (more manual wiring), Nest (framework weight) |
| Pure domain package | Scoring/indicators/money maths testable without mocks; reusable by any future client | Logic inside routes (untestable, duplicated) |
| Store interface, two implementations | Tests/dev run with zero infrastructure while exercising identical semantics; Postgres path stays honest | Testcontainers-only (slow, Docker-dependent), mocking the DB (lies) |
| PostgreSQL, money as NUMERIC | Transactions, `FOR UPDATE`, `SKIP LOCKED`, CHECK constraints — the financial guarantees need a real RDBMS | SQLite (single-writer, weaker concurrency), Mongo (no multi-row transactions by default) |
| Hand-written SQL + Drizzle schema mirror | Full control of locking/upserts; migrations are plain reviewable SQL | ORM-generated queries hiding lock behaviour |
| Postgres rate limiting, no Redis | One less stateful service to run/pay for; atomic upsert is correct at this scale | Redis (extra infra, cost, failure mode) |
| Transactional outbox for alerts | Trigger + event commit atomically; exactly-once effect via idempotency key | In-memory timers (lost on restart), direct order placement in request (partial failure) |
| scrypt (stdlib) | Memory-hard, zero native deps, params pinned + versioned in the hash | bcrypt (72-byte limit), Argon2id (native dep; deferred, not rejected forever) |
| Opaque session tokens, hashed at rest | Instant revocation, no JWT secret rotation/revocation-list problem | JWT (revocation is the hard part; sessions are server state anyway) |
| Synchronizer CSRF token | Works with cookie auth without relying on SameSite alone | SameSite-only (subdomain/legacy gaps) |
| Yahoo no-key primary + optional key override | Works out of the box for Indian + international; keys improve price freshness where available | Key-required (blocks first run), NSE direct (403/cookie walls), broker APIs (account + compliance) |
| Single-file React UI, no router/state lib | The API owns the truth; UI is a thin shell; less to break | Next.js/SSR (unneeded), Redux (overkill for 6 tabs) |
| Render Blueprint staging | Free, Docker-native, Singapore region, declarative env wiring | Paid VPS before the app proved itself; serverless (worker/DB fit is poor) |
| Additive-only migrations | Rollback = previous image; no destructive schema change has ever shipped | Destructive migrations with down-scripts (riskier) |

---

## 16. Known limitations and risks

1. **Yahoo dependency (highest risk).** Unofficial endpoints, no SLA,
   ToS/redistribution questions, and datacenter-IP blocking — already
   observed as blank prices from cloud hosting. A configured
   Finnhub/Alpha Vantage key now restores quotes via the fallback path
   (section 5), but with free-tier limits: Finnhub is US-only and may be
   price-only, Alpha Vantage is ~25 calls/day with BSE-listing prices for
   Indian symbols, and search still needs Yahoo. A public/commercial
   launch needs a licensed provider.
2. **Free-tier staging is disposable.** DB expiry in ~30 days, no backups,
   sleep/wake latency, in-process worker pauses. Not production.
3. **Alerts are periodic, not real-time.** Evaluation on Alerts-tab load
   plus worker ticks; no streaming quotes, no push notifications.
4. **No email infrastructure.** Password reset is operator/CLI-assisted;
   no verification emails, no alert emails.
5. **Paper fills are idealised.** Quoted price, whole shares, no fees,
   taxes, slippage, circuit limits, or market-hours enforcement.
6. **Coach return is not time-weighted** and benchmarks over a fixed
   21-session window; treat as a nudge, not performance attribution.
7. **Single-instance assumptions.** Quote cache and (in-memory) rate
   limits are per-process; horizontal scaling works for the API via
   Postgres state, but caches would diverge (harmless, 60 s TTL).
8. **Alpha Vantage key in query string** (provider requirement) and free
   quota ~25 calls/day; Finnhub free tier is US-symbols only.
9. **Original app data not yet loaded into staging** — migration tooling
   and verification exist and are dry-run-proven; the actual load is a
   pending owner-approved step. A plaintext Alpha Vantage key row in the
   original app's DB remains unverified and should be rotated if real.
10. **No MFA, no account deletion/export UI, no admin user list** — role
    changes are API-only. Registration modes `invite` currently behaves
    like closed (no invite flow implemented).

---

## 17. Phase history

| Phase | Delivered | Evidence |
|---|---|---|
| 1 — Audit + architecture | Evidence-based audit of the original hosted app; target architecture; owner approval | `docs/ARCHITECTURE.md` |
| 2 — Standalone codebase | Monorepo, Fastify API, Postgres schema + outbox, Compose, CI; housekeeping: full-history secret scan, lockfile, Actions v7, `/readyz` UUID fix | CI green; `docs/HOUSEKEEPING.md` |
| 3 — Migration tooling | Export transform, idempotent load, dry-run on real export | `docs/PHASE3_REPORT.md` |
| 4 — Security & auth | scrypt hardening, session lifecycle, CSRF, Postgres rate limiting, audit allowlist, CLI reset, migration 0002; CI secret-scan + audit steps (audit caught and fixed zod/vitest advisories) | `docs/PHASE4_REPORT.md` |
| 5 — Feature parity | Catalog 130→167 (90/77), watchlist rename, `verifyMigration` + `--verify`, parity tests | `docs/PHASE5_REPORT.md` |
| 6 — Staging | Render Blueprint, single-service mode, live staging URL (health verified: `{"ok":true,"store":"postgres"}`) | `docs/PHASE6_STAGING.md` |
| 7 — Prod-readiness verification | Not started; needs owner approval | — |
| 8 — Production | Not started; paid infra + domain, owner approval required | — |

Standing boundaries: no phase starts without explicit owner approval; no
purchases, DNS, visibility changes or production deployment without
approval; the original app/database stay untouched until cutover approval.
