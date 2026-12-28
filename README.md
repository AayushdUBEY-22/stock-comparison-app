# Stock Comparison App

A standalone, owner-controlled web app for comparing **Indian (NSE/BSE)** and
**international** stocks side by side, with a transparent 0–100 trend score,
named watchlists, price alerts, a **paper-trading** simulator (virtual money
only), a Trend Coach, and a SIP what-if simulator.

Indian and international stocks are **segregated everywhere** — catalog,
search results, comparison lists, watchlists, movers, and wallets — so ₹ and $
numbers never get mixed up.

> **Not financial advice.** Trend scores, verdicts, coach nudges and SIP
> projections are informational only. Paper trading uses simulated funds; no
> real orders are ever placed and no broker account is connected.

For the full technical design (diagrams, schema, security model, decision
log), see **[README_ARCHITECTURE.md](README_ARCHITECTURE.md)**.

---

## Live staging

**https://stock-comparison-app-staging.onrender.com**

This is a **staging** deployment on Render's free tier, not production:

| Caveat | What it means for you |
|---|---|
| Service sleeps after ~15 min idle | First visit after a break shows "Application loading" for ~1 minute while it wakes |
| Free Postgres expires ~30 days after creation (+14-day grace) | Staging data is disposable; do not treat it as permanent storage |
| No backups on the free database | Anything important must also exist elsewhere |
| Registration is closed | Only the owner account (seeded at first boot) can log in |
| Prices come from public feeds | Quotes can be delayed; every price is labelled with source + timestamp |

Production (always-on service, backed-up database, custom domain) is a later
phase and needs explicit owner approval plus paid infrastructure.

---

## What the app does

The UI has six tabs (bottom navigation), plus an **🇮🇳 Indian / 🌍
International** market toggle at the top that scopes the Overview movers and
the Markets catalog.

### Overview
- **Strongest trend right now** — the highest-scoring stock from your Compare
  list, with its score, label, reasons and cautions.
- **Movers** — top gainers for the selected market from the catalog.
- **Paper portfolio summary** — your virtual ₹ and $ cash balances.

### Markets
- **Search any stock** by name or ticker (e.g. `Motilal`, `Google`,
  `ideaForge`). Search goes beyond the built-in catalog via Yahoo Finance
  search; results are split into Indian and International groups, each with
  an "Add to compare" button. Symbols that cannot be priced are never added —
  no fake tickers.
- **Catalog** — 167 built-in stocks: **90 Indian** (majors, finance & ETFs
  including Motilal Oswal and Invesco India ETFs, indices like NIFTY 50 /
  SENSEX / NIFTY Bank, plus an extended list) and **77 international**
  (majors, tech & growth, indices like S&P 500 / NASDAQ / Dow). A screener
  filter narrows the list to all / gainers / losers / strong trend
  (score ≥ 58).
- **Chart** button per stock — 6-month price sparkline plus indicators
  (SMA 20/50, EMA 20, RSI 14, MACD, Bollinger Bands).
- **Compare** and **Paper buy** buttons per stock.
- **Watchlists** (bottom of the Markets tab) — create up to 10 named lists,
  add symbols (e.g. `RELIANCE.NS`, `AAPL`), rename, delete. Each list shows
  its Indian and International symbols separately.

### Compare
- Your comparison set (maximum **10 stocks**), split into Indian and
  International sections, each row showing price, day change %, trend
  score/label, data source, timestamp and market state
  (live / delayed / closed). Remove stocks here; add them from Markets.
- The combined verdict (highest score across both markets) appears on
  Overview.
- **Data source settings** (owner/admin only) — optional Finnhub / Alpha
  Vantage API keys, see below.

### Portfolio (paper trading — simulated)
- Two virtual wallets: **₹10,00,000 INR** and **$100,000 USD**. Indian stocks
  settle from the ₹ wallet, international stocks from the $ wallet.
- **Paper buy** from Markets (quantity prompt), **Paper sell** from your
  holdings. Orders execute at the current quoted price.
- Holdings show quantity, average price, live price and P&L %; order history
  is listed below. **Reset paper portfolio** restores the starting balances
  and clears holdings/orders.
- Indices (symbols starting with `^`, e.g. `^NSEI`) cannot be paper-traded.

### Coach
- **Trend Coach** — plain-language nudges about your paper portfolio:
  concentration above 30% in one stock, RSI above 70 (chasing strength),
  averaging down a weak trend, and whether you are beating or trailing
  NIFTY 50 over ~1 month. NIFTY and S&P 500 1-month returns are shown for
  context.
- **SIP what-if simulator** — monthly amount, years, assumed annual return →
  invested vs estimated value. The assumed return is always labelled; it is
  arithmetic, not a promise.

### Alerts
- **GTT-style price alerts**: symbol, condition (rises above / falls below),
  target price, and an optional paper-buy quantity.
- When the condition is met, the alert triggers and — if a quantity was set —
  the worker places the paper buy **exactly once** (transactional outbox +
  idempotency; see the architecture doc). Alerts are evaluated when you open
  the Alerts tab / refresh, and by the background worker; on the free staging
  tier the worker pauses while the service sleeps and catches up on wake, so
  treat alerts as "checked periodically", not real-time GTT.

---

## The trend score, in plain language

Every priced stock gets a **0–100 momentum score** computed from its daily
closing prices (up to ~6 months of history). It is a weighted blend of five
transparent components — no black box:

| Component | Weight | What it measures |
|---|---|---|
| Returns | 38% | 5-, 21- and 63-session % returns (recent moves count more) |
| Trend structure | 27% | Price vs 20-day and 50-day averages; 20-day vs 50-day |
| RSI (14) | 13% | Momentum oscillator value |
| Volatility | 10% | Annualised volatility — calmer stocks score higher |
| 52-week position | 12% | Where the price sits between its 52-week low and high |

Labels: **≥72** Strong uptrend · **58–71** Uptrend · **43–57** Neutral ·
**29–42** Downtrend · **<29** Strong downtrend.

Each score ships with human-readable **reasons** ("Up 6.2% in ~1 month",
"Trading above its 20-day average") and **cautions** ("RSI 78 — extended,
pullback risk"). The verdict is simply the highest score in your Compare
list. A high score means "the recent trend is strong" — it does **not** mean
the stock is cheap, safe, or likely to keep rising.

---

## How to use it

1. **Open the app** and log in with the owner email/password. (On staging,
   registration is closed; the owner account was seeded from environment
   variables at first boot.) Sessions last up to 30 days, expiring after
   7 days idle.
2. **Pick your market** with the 🇮🇳 / 🌍 toggle.
3. **Find stocks** in Markets: browse the catalog, use the screener filter,
   or search by name/ticker. Tap **Chart** to see the sparkline + indicators.
4. **Build your comparison**: "Add to compare" / "Compare" on up to 10
   stocks. Check the Compare tab for the split view and Overview for the
   verdict.
5. **Watchlists**: in Markets, create a named list, then add symbols by
   ticker (`RELIANCE.NS` for NSE, `AAPL` for US). Rename/delete as needed.
6. **Paper trade**: "Paper buy" on any catalog row, enter a quantity. Watch
   holdings and P&L in Portfolio; sell from there. Reset any time to start
   over with fresh virtual funds.
7. **Alerts**: in Alerts, set symbol + condition + target price, optionally
   a paper-buy quantity. Cancel active alerts from the same list.
8. **Coach + SIP**: open Coach for nudges and the SIP simulator.
9. **Refresh** (↻ button) reloads catalog, comparison, portfolio, watchlists,
   alerts and coach. Prices are cached server-side for ~60 seconds per
   symbol/range, so hammering Refresh will not produce tick-by-tick updates.

### Data source settings (owner/admin)

No API key is required: quotes and history come from the Yahoo Finance
public feed, and every price is labelled with its source, timestamp and
live/delayed/closed state. Prices are never invented — if a provider fails,
the stock is shown as unavailable rather than with a made-up number.

Optionally, in **Compare → Data source (owner only)** you can save:

- **Finnhub API key** — refreshes the *current price* of international
  (US) stocks, and becomes the fallback source for the whole quote if
  Yahoo is unreachable (history may be unavailable on free plans; the row
  is then labelled "price only, history unavailable" and shows no trend
  score rather than a made-up one).
- **Alpha Vantage API key** — refreshes the *current price* of any stock,
  and likewise becomes the fallback source (with ~100 sessions of daily
  history) if Yahoo is unreachable. Indian symbols resolve to their BSE
  listing and are labelled as such. Free tier is only ~25 calls/day, so
  fallback quotes are cached for 15 minutes.

Keys are encrypted server-side (AES-256-GCM), are write-only (only the last
4 characters are ever shown back, masked), and can also be supplied via
`FINNHUB_API_KEY` / `ALPHA_VANTAGE_API_KEY` environment variables. Normally
history, charts and trend scores come from Yahoo; a saved key is what keeps
prices visible when Yahoo blocks your host — see Troubleshooting.

---

## Local development

Requirements: **Node.js ≥ 24** (LTS). Docker is optional (Compose path).

### Option A — no Docker (fastest)

```bash
git clone https://github.com/AayushdUBEY-22/stock-comparison-app.git
cd stock-comparison-app
npm install
cp .env.example .env   # set OWNER_EMAIL / OWNER_PASSWORD / SESSION_SECRET
npm run build

# terminal 1 — API on http://localhost:8080
# (no DATABASE_URL => in-memory store; data lost on restart, dev only)
OWNER_EMAIL=owner@example.com OWNER_PASSWORD='choose-a-long-password' npm start

# terminal 2 — web dev server on http://localhost:5173 (proxies /api to :8080)
npm run dev:web
```

Open http://localhost:5173 and log in with the owner credentials above.
Registration is open in development (`REGISTRATION_MODE` defaults to open
outside production), so you can also register a normal user account.
Passwords must be 12–128 characters.

### Option B — Docker Compose (Postgres + API + worker + web)

```bash
cp .env.example .env   # set OWNER_*, SESSION_SECRET, ENCRYPTION_KEY (64 hex)
npm install && npm run build   # builds apps/web/dist for the nginx container
docker compose up --build
# web: http://localhost:5173   api health: http://localhost:8080/healthz
```

Compose starts four services: Postgres 16 (SQL migrations in
`packages/db/migrations/` run via initdb on first boot), the API, the outbox
worker, and nginx serving the web build with `/api` proxied to the API.
Ports are overridable via `API_PORT` / `WEB_PORT`.

### Environment variables

See [`.env.example`](.env.example) for the annotated list. The important ones:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string. Empty = in-memory store (dev/tests only) |
| `OWNER_EMAIL` / `OWNER_PASSWORD` / `OWNER_NAME` | Seeds the owner account on first boot **only when zero users exist**. In production the password must be ≥16 chars and not a known default, or the app refuses to boot. Delete both after first login |
| `SESSION_SECRET` | Long random string for session cookie signing |
| `ENCRYPTION_KEY` | Exactly 64 hex chars; AES-256-GCM key encrypting provider API keys at rest. Losing/changing it makes stored keys undecryptable |
| `FINNHUB_API_KEY` / `ALPHA_VANTAGE_API_KEY` | Optional provider keys (or save them in the UI) |
| `REGISTRATION_MODE` | `open` \| `invite` \| `closed` (default: closed in production, open in dev) |
| `CORS_ORIGINS` | Comma-separated exact origins; empty = same-origin only |
| `SERVE_STATIC_WEB` / `RUN_MIGRATIONS_ON_BOOT` / `RUN_WORKER_IN_PROCESS` | Single-service mode flags for hosts like Render free tier (all default off) |

Never commit a real `.env`.

### Scripts and tests

```bash
npm run typecheck     # TypeScript across all workspaces
npm test              # 74 tests: domain maths, API, security, parity, staging
npm run build         # domain -> db -> api -> web
npm run scan:secrets  # high-confidence secret patterns over tracked files
npm run audit:security  # npm audit --audit-level=high
npm run dev:api       # API with tsx watch
npm run dev:web       # Vite dev server
npm start             # built API (node apps/api/dist/index.js)
```

CI (`.github/workflows/ci.yml`) runs on every push to `main`: `npm ci`,
typecheck, tests, build, secret scan, dependency audit, a
no-proprietary-runtime grep, then a Docker Compose smoke test against
`/healthz` and `/readyz` with disposable credentials.

---

## Deployment

### Render (current staging)

The repo ships a [`render.yaml`](render.yaml) Blueprint: one free Docker web
service (Singapore) + one free Postgres database, running in single-service
mode (the API serves the built UI same-origin, applies migrations on boot,
and runs the outbox worker in-process — Render free tier has no background
worker). Full checklist, smoke tests and rollback:
[docs/PHASE6_STAGING.md](docs/PHASE6_STAGING.md).

One-click start:
https://render.com/deploy?repo=https://github.com/AayushdUBEY-22/stock-comparison-app

You will be prompted for `ENCRYPTION_KEY` (64 hex), `OWNER_EMAIL` and
`OWNER_PASSWORD` (≥16 chars). Provider keys can stay blank.

### Any other Docker host / VPS

Build the image from the root `Dockerfile`, run the API and worker
(`node apps/api/dist/worker.js`) with `DATABASE_URL` pointing at managed
Postgres, and either serve `apps/web/dist` statically with `/api` proxied to
the API, or set `SERVE_STATIC_WEB=1` + `RUN_MIGRATIONS_ON_BOOT=1` +
`RUN_WORKER_IN_PROCESS=1` for the single-service topology. Migrations are
additive and idempotent (`packages/db/migrations/0001_init.sql`,
`0002_security.sql`); apply them explicitly or via the boot flag.

Before any public/commercial launch, read the data-licensing note in
[README_ARCHITECTURE.md](README_ARCHITECTURE.md#known-limitations-and-risks):
the no-key Yahoo feed is unofficial, has no SLA, and may block datacenter
IPs or prohibit redistribution.

---

## FAQ / troubleshooting

**Prices are blank / stocks show as unavailable.**
The app never invents prices. Normally quotes and history come from Yahoo
Finance's public endpoints, and Yahoo frequently throttles or blocks
cloud/datacenter IPs (including Render's). Fix: save a free
[Finnhub](https://finnhub.io/register) key (international stocks) and/or an
Alpha Vantage key (any stock; Indian symbols use their BSE listing) in
**Compare → Data source (owner only)**. When Yahoo fails, the app falls
back to the key provider for the whole quote, labelled with that source —
Finnhub free plans may give price only ("price only, history unavailable",
no trend score), Alpha Vantage gives daily history but only ~25 calls/day
on the free tier. Without any key, a Yahoo block still means unavailable
rows; search also remains Yahoo-based. For a public/commercial launch, use
a licensed market-data provider (see architecture doc, "Known limitations
and risks").

**First load takes ~1 minute / "Application loading".**
Render free tier sleeps after ~15 minutes idle. The first request wakes the
service; subsequent loads are normal until it sleeps again.

**The app refuses to boot: "OWNER_PASSWORD must be >=16 chars…".**
In production the seeded owner password must be at least 16 characters and
not a known default (`password`, `admin`, `change-me`, …). Fix
`OWNER_PASSWORD` in your platform's environment settings and redeploy.
Login/register passwords generally must be 12–128 characters.

**I forgot the owner password.**
Password reset is operator-assisted (no email provider yet): with shell
access and `DATABASE_URL`, run
`node apps/api/dist/reset-password-cli.js issue <email>` to mint a
single-use token (30 min), then redeem it via the CLI or the
`/api/v1/auth/password-reset/redeem` endpoint. Resetting revokes all
sessions for the account.

**Why can't I register on staging?**
`REGISTRATION_MODE=closed` in production by design. The owner can change
roles via the owner-only admin API; open registration is a deliberate
decision, not a default.

**Are the paper-trading prices real?**
They are the same labelled quotes shown elsewhere (source + timestamp),
executed against virtual wallets. Fills are simulated at the quoted price —
no slippage, fees, taxes, or partial fills are modelled.

**Why is a stock's price "delayed" or "closed"?**
Market state is derived from the quote timestamp: under ~20 minutes old =
live, under ~24 hours = delayed, older = closed (e.g. last session's close
on a weekend).

**Data disappeared after a restart (local dev).**
Without `DATABASE_URL` the API uses an in-memory store. Use Docker Compose
or set `DATABASE_URL` to a real Postgres for persistence.

---

## Project status

Built in owner-approved phases; details in [docs/](docs/) and
[docs/STATUS.md](docs/STATUS.md).

| Phase | What | Status |
|---|---|---|
| 1 | Audit + architecture | ✅ [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| 2 | Standalone codebase + GitHub repo + CI | ✅ |
| 3 | PostgreSQL migration tooling + dry-run | ✅ code complete; actual data load pending |
| 4 | Security & authentication hardening | ✅ [docs/PHASE4_REPORT.md](docs/PHASE4_REPORT.md) |
| 5 | Feature parity (catalog 167) + migration verify | ✅ [docs/PHASE5_REPORT.md](docs/PHASE5_REPORT.md) |
| 6 | Staging on Render free tier | ✅ live (see caveats above) |
| 7 | Security / production-readiness verification | ⏳ pending owner approval |
| 8 | Production deployment | ⏳ pending owner approval (paid infra) |

Repository: https://github.com/AayushdUBEY-22/stock-comparison-app
(public, default branch `main`). No proprietary runtime dependency — clone,
configure env, deploy on any cloud.

## Disclaimer

This software is for education and personal experimentation. It is **not
financial advice**, not a broker, and not a recommendation to buy or sell
any security. Market data may be delayed or inaccurate. Paper-trading
results do not predict real trading results.
