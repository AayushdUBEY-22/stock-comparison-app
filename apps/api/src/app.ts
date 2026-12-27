import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import { z } from "zod";
import {
  basketPlan, coachNudges, holdingPnl, marketOf, rsi, sipProjection,
  bollinger, ema, macd, sma,
} from "@sca/domain";
import type { Store, User } from "./store.js";
import { CATALOG, getQuote, searchStocks, type ProviderKeys } from "./market.js";
import {
  decryptSecret, encryptSecret, hashPassword, hashToken, maskKey,
  newSessionToken, verifyPassword,
} from "./crypto.js";
import { evaluateAlerts } from "./worker.js";

const symbolSchema = z.string().regex(/^[A-Za-z0-9.\-^=&]{1,20}$/).transform((s) => s.toUpperCase());
const SESSION_COOKIE = "sca_session";

declare module "fastify" {
  interface FastifyRequest { user?: User; }
}

export function buildApp(store: Store) {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
  void app.register(cookie);

  // Simple per-IP rate limit (Phase 4 hardening: move to Redis/shared store).
  const hits = new Map<string, { n: number; reset: number }>();
  app.addHook("onRequest", async (req, reply) => {
    const key = req.ip;
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + 60_000 });
    else if (++h.n > 300) return reply.code(429).send(err("rate_limited", "Too many requests"));
  });

  const err = (code: string, message: string) => ({ error: { code, message } });
  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof z.ZodError) return reply.code(400).send(err("validation", e.issues[0]?.message ?? "invalid input"));
    const msg = e instanceof Error ? e.message : "internal error";
    const known = /insufficient|limit|already registered|no data|no price|provider HTTP/.test(msg);
    return reply.code(known ? 400 : 500).send(err(known ? "bad_request" : "internal", known ? msg : "internal error"));
  });

  async function requireUser(req: FastifyRequest, reply: FastifyReply) {
    const token = req.cookies[SESSION_COOKIE];
    const user = token ? await store.getUserBySession(hashToken(token)) : null;
    if (!user) { await reply.code(401).send(err("unauthorized", "Login required")); return null; }
    req.user = user;
    return user;
  }
  function requireRole(user: User, reply: FastifyReply, roles: string[]) {
    if (!roles.includes(user.role)) {
      void reply.code(403).send(err("forbidden", "Insufficient role"));
      return false;
    }
    return true;
  }
  async function providerKeys(userId: string): Promise<ProviderKeys> {
    const s = await store.getSettings(userId);
    return {
      mode: s.mode,
      finnhub: (s.finnhubKeyEncrypted ? decryptSecret(s.finnhubKeyEncrypted) : null) ?? process.env.FINNHUB_API_KEY ?? null,
      alphaVantage: (s.alphaVantageKeyEncrypted ? decryptSecret(s.alphaVantageKeyEncrypted) : null) ?? process.env.ALPHA_VANTAGE_API_KEY ?? null,
    };
  }
  const publicQuote = (q: Awaited<ReturnType<typeof getQuote>>) => {
    const { closes: _c, bars: _b, ...rest } = q;
    return { ...rest, simulated: false };
  };

  /* health */
  app.get("/healthz", async () => ({ ok: true, store: store.kind }));
  app.get("/readyz", async (_req, reply) => {
    try { await store.getComparison("00000000-0000-0000-0000-000000000000"); return { ok: true }; }
    catch { return reply.code(503).send(err("not_ready", "store unavailable")); }
  });

  /* auth */
  const authBody = z.object({
    email: z.string().email().max(200), password: z.string().min(8).max(200),
    name: z.string().min(1).max(100).optional(),
  });
  async function startSession(reply: FastifyReply, user: User) {
    const token = newSessionToken();
    await store.createSession(user.id, hashToken(token), new Date(Date.now() + 30 * 24 * 3600_000));
    await store.ensureSeed(user.id);
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true, sameSite: "lax", path: "/",
      secure: process.env.NODE_ENV === "production", maxAge: 30 * 24 * 3600,
    });
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  }
  app.post("/api/v1/auth/register", async (req, reply) => {
    const body = authBody.parse(req.body);
    const user = await store.createUser(body.email.toLowerCase(), body.name ?? body.email, hashPassword(body.password), "user");
    await store.audit(user.id, "auth.register", {});
    return startSession(reply, user);
  });
  app.post("/api/v1/auth/login", async (req, reply) => {
    const body = authBody.parse(req.body);
    const user = await store.getUserByEmail(body.email.toLowerCase());
    if (!user || !verifyPassword(body.password, user.passwordHash)) {
      return reply.code(401).send(err("unauthorized", "Invalid email or password"));
    }
    await store.audit(user.id, "auth.login", {});
    return startSession(reply, user);
  });
  app.post("/api/v1/auth/logout", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await store.deleteSession(hashToken(token));
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });
  app.get("/api/v1/auth/me", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  });

  /* catalog + search (authenticated; prices labelled with source/asOf) */
  app.get("/api/v1/catalog", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const market = (req.query as { market?: string }).market;
    const entries = CATALOG.filter((c) => !market || c.market === market);
    const keys = await providerKeys(user.id);
    const priced = await Promise.allSettled(entries.map(async (c) => ({
      ...c, quote: publicQuote(await getQuote(c.symbol, keys, "1mo")),
    })));
    const items = priced.filter((p) => p.status === "fulfilled").map((p) => (p as PromiseFulfilledResult<unknown>).value);
    const movers = (m: string) => {
      const list = (items as { market: string; quote: { changePercent: number | null } }[])
        .filter((i) => i.market === m && i.quote.changePercent != null)
        .sort((a, b) => (b.quote.changePercent ?? 0) - (a.quote.changePercent ?? 0));
      return { gainers: list.slice(0, 5), losers: list.slice(-5).reverse() };
    };
    return {
      items, unavailable: entries.length - items.length,
      movers: { IN: movers("IN"), INTL: movers("INTL") },
      disclaimer: "Market data via public feeds; may be delayed. Not financial advice.",
    };
  });
  app.get("/api/v1/search", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const q = z.string().min(2).max(40).parse((req.query as { q?: string }).q ?? "");
    const results = await searchStocks(q) as { market: string }[];
    return {
      indian: results.filter((r) => r.market === "IN"),
      international: results.filter((r) => r.market === "INTL"),
    };
  });

  /* comparison */
  async function comparisonPayload(userId: string) {
    const symbols = await store.getComparison(userId);
    const keys = await providerKeys(userId);
    const settled = await Promise.allSettled(symbols.map(async (s) => publicQuote(await getQuote(s, keys))));
    const stocks = settled.filter((p) => p.status === "fulfilled").map((p) => (p as PromiseFulfilledResult<ReturnType<typeof publicQuote>>).value);
    const ranked = [...stocks].sort((a, b) => (b.score?.score ?? 0) - (a.score?.score ?? 0));
    return {
      indian: stocks.filter((s) => s.market === "IN"),
      international: stocks.filter((s) => s.market === "INTL"),
      verdict: ranked[0]
        ? { symbol: ranked[0].symbol, score: ranked[0].score?.score, label: ranked[0].score?.label, reasons: ranked[0].score?.reasons, cautions: ranked[0].score?.cautions }
        : null,
      disclaimer: "Trend score only — not financial advice.",
    };
  }
  app.get("/api/v1/comparison", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    return comparisonPayload(user.id);
  });
  app.post("/api/v1/comparison", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { symbol } = z.object({ symbol: symbolSchema }).parse(req.body);
    await getQuote(symbol, await providerKeys(user.id), "1mo"); // verify it prices; never add fake tickers
    await store.addComparison(user.id, symbol);
    return comparisonPayload(user.id);
  });
  app.delete("/api/v1/comparison/:symbol", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const symbol = symbolSchema.parse((req.params as { symbol: string }).symbol);
    await store.removeComparison(user.id, symbol);
    return comparisonPayload(user.id);
  });

  /* stock detail */
  app.get("/api/v1/stocks/:symbol/detail", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const symbol = symbolSchema.parse((req.params as { symbol: string }).symbol);
    const range = z.enum(["1mo", "3mo", "6mo", "1y"]).catch("6mo").parse((req.query as { range?: string }).range);
    const q = await getQuote(symbol, await providerKeys(user.id), range);
    return {
      ...publicQuote(q), bars: q.bars,
      indicators: {
        sma20: sma(q.closes, 20), sma50: sma(q.closes, 50), ema20: ema(q.closes, 20),
        rsi14: rsi(q.closes), macd: macd(q.closes), bollinger: bollinger(q.closes),
      },
    };
  });

  /* watchlists */
  app.get("/api/v1/watchlists", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const lists = await store.listWatchlists(user.id);
    const keys = await providerKeys(user.id);
    return {
      watchlists: await Promise.all(lists.map(async (w) => ({
        ...w,
        indian: w.symbols.filter((s) => marketOf(s) === "IN"),
        international: w.symbols.filter((s) => marketOf(s) === "INTL"),
        quotes: (await Promise.allSettled(w.symbols.map(async (s) => publicQuote(await getQuote(s, keys, "1mo")))))
          .filter((p) => p.status === "fulfilled").map((p) => (p as PromiseFulfilledResult<unknown>).value),
      }))),
    };
  });
  app.post("/api/v1/watchlists", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { name } = z.object({ name: z.string().min(1).max(60) }).parse(req.body);
    return { watchlist: await store.createWatchlist(user.id, name) };
  });
  app.delete("/api/v1/watchlists/:id", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const ok = await store.deleteWatchlist(user.id, (req.params as { id: string }).id);
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "watchlist not found"));
  });
  app.post("/api/v1/watchlists/:id/items", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { symbol } = z.object({ symbol: symbolSchema }).parse(req.body);
    await getQuote(symbol, await providerKeys(user.id), "1mo");
    const ok = await store.addWatchlistItem(user.id, (req.params as { id: string }).id, symbol);
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "watchlist not found"));
  });
  app.delete("/api/v1/watchlists/:id/items/:symbol", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const p = req.params as { id: string; symbol: string };
    const ok = await store.removeWatchlistItem(user.id, p.id, symbolSchema.parse(p.symbol));
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "item not found"));
  });

  /* paper portfolio (SIMULATED — virtual funds only) */
  async function portfolioPayload(userId: string) {
    const p = await store.getPortfolio(userId);
    const keys = await providerKeys(userId);
    const holdings = await Promise.all(p.holdings.map(async (h) => {
      try {
        const q = await getQuote(h.symbol, keys, "1mo");
        return { ...h, market: marketOf(h.symbol), livePrice: q.price, source: q.source, asOf: q.asOf, ...holdingPnl(h, q.price) };
      } catch {
        return { ...h, market: marketOf(h.symbol), livePrice: null, source: null, asOf: null, invested: h.quantity * h.avgPrice, current: null, pnl: null, pnlPercent: null };
      }
    }));
    return { simulated: true, label: "Paper trading — virtual funds, no real orders", wallets: p.wallets, holdings, orders: p.orders };
  }
  app.get("/api/v1/portfolio", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    return portfolioPayload(user.id);
  });
  const orderBody = z.object({
    symbol: symbolSchema, side: z.enum(["buy", "sell"]),
    quantity: z.number().int().min(1).max(100_000),
    idempotencyKey: z.string().min(8).max(100),
  });
  app.post("/api/v1/portfolio/orders", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const body = orderBody.parse(req.body);
    if (body.symbol.startsWith("^")) return reply.code(400).send(err("bad_request", "indices cannot be paper-traded"));
    const q = await getQuote(body.symbol, await providerKeys(user.id), "1mo");
    const { order, duplicate } = await store.placeOrder(user.id, { ...body, price: q.price });
    await store.audit(user.id, "paper.order", { symbol: body.symbol, side: body.side, duplicate });
    return { simulated: true, order, duplicate, priceSource: q.source, priceAsOf: q.asOf };
  });
  app.post("/api/v1/portfolio/basket", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const { amount, market, idempotencyKey } = z.object({
      amount: z.number().min(100).max(10_000_000), market: z.enum(["IN", "INTL"]),
      idempotencyKey: z.string().min(8).max(100),
    }).parse(req.body);
    const symbols = (await store.getComparison(user.id)).filter((s) => marketOf(s) === market && !s.startsWith("^"));
    const keys = await providerKeys(user.id);
    const prices: Record<string, number> = {};
    for (const s of symbols) { try { prices[s] = (await getQuote(s, keys, "1mo")).price; } catch { /* skip unpriced */ } }
    const plan = basketPlan(symbols, prices, amount);
    const orders = [];
    for (const leg of plan) {
      const { order, duplicate } = await store.placeOrder(user.id, {
        symbol: leg.symbol, side: "buy", quantity: leg.quantity, price: leg.price,
        idempotencyKey: `${idempotencyKey}:${leg.symbol}`,
      });
      orders.push({ order, duplicate });
    }
    return { simulated: true, orders };
  });
  app.post("/api/v1/portfolio/reset", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    await store.resetPortfolio(user.id);
    await store.audit(user.id, "paper.reset", {});
    return portfolioPayload(user.id);
  });

  /* alerts (GTT-style; evaluation writes outbox events transactionally) */
  app.get("/api/v1/alerts", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const keys = await providerKeys(user.id);
    await evaluateAlerts(store, user.id, async (s) => (await getQuote(s, keys, "1mo")).price).catch(() => 0);
    return { alerts: await store.listAlerts(user.id) };
  });
  app.post("/api/v1/alerts", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const body = z.object({
      symbol: symbolSchema, condition: z.enum(["above", "below"]),
      targetPrice: z.number().positive(),
      paperOrderQty: z.number().int().min(1).max(100_000).nullable().optional(),
      paperOrderSide: z.enum(["buy", "sell"]).nullable().optional(),
    }).parse(req.body);
    const alert = await store.createAlert(user.id, {
      symbol: body.symbol, condition: body.condition, targetPrice: body.targetPrice,
      paperOrderQty: body.paperOrderQty ?? null, paperOrderSide: body.paperOrderSide ?? null,
    });
    return { alert };
  });
  app.delete("/api/v1/alerts/:id", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const ok = await store.deleteAlert(user.id, (req.params as { id: string }).id);
    return ok ? { ok: true } : reply.code(404).send(err("not_found", "alert not found"));
  });

  /* trend coach + SIP simulator */
  app.get("/api/v1/coach", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const keys = await providerKeys(user.id);
    const p = await store.getPortfolio(user.id);
    const enriched = await Promise.all(p.holdings.map(async (h) => {
      try {
        const q = await getQuote(h.symbol, keys);
        const pnl = holdingPnl(h, q.price);
        return { symbol: h.symbol, currentValue: pnl.current, pnlPercent: pnl.pnlPercent, rsi: rsi(q.closes), score: q.score?.score ?? null };
      } catch { return null; }
    }));
    const holdings = enriched.filter((x): x is NonNullable<typeof x> => x != null);
    const bench = async (symbol: string) => {
      try {
        const q = await getQuote(symbol, keys, "3mo");
        const c = q.closes;
        return c.length > 21 ? ((c[c.length - 1] - c[c.length - 22]) / c[c.length - 22]) * 100 : null;
      } catch { return null; }
    };
    const invested = p.holdings.reduce((a, h) => a + h.quantity * h.avgPrice, 0);
    const current = holdings.reduce((a, h) => a + h.currentValue, 0);
    const portfolioReturn = invested > 0 ? ((current - invested) / invested) * 100 : null;
    return {
      simulated: true,
      nudges: coachNudges({ holdings, portfolioReturnPercent: portfolioReturn, benchmarkReturnPercent: await bench("^NSEI"), benchmarkName: "NIFTY 50" }),
      benchmarks: { nifty1mPercent: await bench("^NSEI"), sp5001mPercent: await bench("^GSPC") },
      portfolioReturnPercent: portfolioReturn,
      disclaimer: "Paper portfolio coaching only — not financial advice.",
    };
  });
  app.post("/api/v1/simulate/sip", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const body = z.object({
      monthly: z.number().min(100).max(10_000_000), years: z.number().min(1).max(40),
      assumedAnnualReturnPercent: z.number().min(-10).max(30),
    }).parse(req.body);
    return sipProjection(body.monthly, body.years, body.assumedAnnualReturnPercent);
  });

  /* data-source settings — owner/admin only; keys write-only, encrypted at rest */
  app.get("/api/v1/settings/data-source", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user || !requireRole(user, reply, ["owner", "admin"])) return;
    const s = await store.getSettings(user.id);
    const finnhub = s.finnhubKeyEncrypted ? decryptSecret(s.finnhubKeyEncrypted) : null;
    const av = s.alphaVantageKeyEncrypted ? decryptSecret(s.alphaVantageKeyEncrypted) : null;
    return {
      mode: s.mode,
      finnhub: { configured: Boolean(finnhub), masked: maskKey(finnhub) },
      alphaVantage: { configured: Boolean(av), masked: maskKey(av) },
    };
  });
  app.put("/api/v1/settings/data-source", async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user || !requireRole(user, reply, ["owner", "admin"])) return;
    const body = z.object({
      mode: z.enum(["auto", "yahoo", "finnhub", "alpha_vantage"]),
      finnhubApiKey: z.string().max(200).nullable().optional(),
      alphaVantageApiKey: z.string().max(200).nullable().optional(),
    }).parse(req.body);
    const current = await store.getSettings(user.id);
    const next = { ...current, mode: body.mode };
    if (body.finnhubApiKey !== undefined) {
      next.finnhubKeyEncrypted = body.finnhubApiKey ? encryptSecret(body.finnhubApiKey) : null;
    }
    if (body.alphaVantageApiKey !== undefined) {
      next.alphaVantageKeyEncrypted = body.alphaVantageApiKey ? encryptSecret(body.alphaVantageApiKey) : null;
    }
    await store.saveSettings(user.id, next);
    await store.audit(user.id, "settings.data-source", { mode: body.mode });
    return { ok: true, mode: body.mode };
  });

  return app;
}
